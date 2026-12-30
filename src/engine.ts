import { randomUUID } from 'node:crypto';
import { access, constants, cp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type Access, accessKinds, isPrivate, isRisky, NO_ACCESS } from './access.ts';
import { AssetStore } from './assets.ts';
import { bundleModules } from './bundle.ts';
import type { Options } from './config.ts';
import { type Crawl, crawlSite, type Page } from './crawl.ts';
import { type FetchedPage, Fetcher } from './fetcher.ts';
import { prettify } from './format.ts';
import { groupLayouts, nameLayouts } from './layout.ts';
import { Pace, runWorkers } from './pace.ts';
import { extractPartials, type Partial as SharedPart } from './partials.ts';
import { PageFiles } from './paths.ts';
import { saveRequested } from './requested.ts';
import { getUnfinished, lock, PageStore, partialDir, projectDir, type SavedPage, unlock, writeRun } from './store.ts';
import { buildTemplate, type Links } from './template.ts';
import type { Trap } from './traps.ts';
import { canonical, inScope, looksLikePage, pageKey, sameSite, sectionOf, siteDir, startUrls } from './url.ts';

const THUMBNAILS = '.thumbnails';

export interface Progress {
  phase: 'crawling' | 'building' | 'checking' | 'capturing' | 'done';
  /** Progress within the phase. While crawling, the total grows as links are found. */
  done: number;
  total: number;
  pages: number;
  /** Pages known so far, visited or not. */
  found: number;
  failed: number;
  duplicates: number;
  assets: number;
  /** Saved so far: pages, then also files. */
  bytes: number;
  /** How fast this phase goes, or null while that is unknown. */
  perMinute: number | null;
  /** Estimate for this phase, or null while that is unknown. */
  secondsLeft: number | null;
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
  stats: {
    pages: number;
    assets: number;
    bytes: number;
    skipped?: number;
    /** The limit that ended the visit early, if one did, and how many found pages were left. */
    stopped?: Crawl['stopped'];
    unvisited?: number;
    tooDeep?: number;
    duplicates?: number;
  };
  /** Endless links that were not followed. */
  traps?: Trap[];
  failedPages: { url: string; error: string }[];
  failedAssets: { url: string; error: string }[];
}

export interface Result {
  dir: string;
  manifest: Manifest;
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

/** Says in one sentence what a run left out, or returns null. */
export function describeStop(stats: Manifest['stats'], options: Options): string | null {
  const { stopped, unvisited = 0, tooDeep = 0 } = stats;
  const pages = (n: number) => `${n} found page${n === 1 ? ' was' : 's were'} not visited`;
  if (stopped === 'pages' && !options.maxPages) return `More links were found than can be tracked. ${pages(unvisited)}.`;
  if (stopped === 'pages') return `Stopped at the page limit of ${options.maxPages}. ${pages(unvisited)}.`;
  if (stopped === 'time') return `Stopped at the time limit. ${pages(unvisited)}.`;
  if (stopped === 'failures') return `Stopped because too many pages failed. ${pages(unvisited)}.`;
  if (tooDeep) return `${pages(tooDeep)} because of the link depth of ${options.maxDepth}.`;
  return null;
}

export async function mimic(
  input: string,
  options: Options,
  force: boolean,
  hooks: Hooks = {},
  access: Access = NO_ACCESS,
  resume = false,
): Promise<Result> {
  const signal = hooks.signal ?? new AbortController().signal;
  const log = hooks.log ?? (() => {});
  // Private details are not tried over plain http unless the address asks for it.
  const candidates = startUrls(input).slice(0, isPrivate(access) ? 1 : undefined);
  const outRoot = path.resolve(options.out);
  // Checked now to fail fast, and again below in case the site redirects elsewhere.
  await checkTarget(path.join(outRoot, siteDir(new URL(candidates[0]!), options.name)), force);

  const everyPage = options.save === 'pages';
  const name = projectDir(input, options.name);
  // Runs that can be resumed work in a folder that the next run can find.
  const work = everyPage ? partialDir(outRoot, name) : path.join(outRoot, `.tmp-${randomUUID()}`);
  if (resume && !everyPage) throw new Error('Only runs that save every page can be resumed (--save pages)');
  const earlier = everyPage ? await getUnfinished(outRoot, name) : null;
  if (resume) {
    if (!earlier) throw new Error(`There is no stopped run of ${name} to resume`);
    if (pageKey(earlier.source) !== pageKey(candidates[0]!))
      throw new Error(`The stopped run started at ${earlier.source}. Use that address.`);
    const missing = earlier.access.filter((kind) => !accessKinds(access).includes(kind));
    if (missing.length) throw new Error(`The stopped run used: ${missing.join(', ')}. Those details are never saved, so enter them again.`);
  } else if (earlier && !force) {
    throw new Error(
      `A stopped run of ${name} has ${earlier.pages} saved page(s). Resume it (--resume), or replace it and start over (--force).`,
    );
  }
  if (everyPage) await lock(work);

  const fetcher = new Fetcher(options, access, new URL(candidates[0]!), signal, (m) => log(m, 'warn'));
  const store = new PageStore(work);
  let visited = 0;
  let left: number | undefined;
  // An earlier stopped run is only given up once the new one has reached the site.
  let keep = earlier !== null;
  let isReady = false;
  let assets: AssetStore | undefined;
  try {
    let home: FetchedPage | null = null;
    if (!resume) {
      home = await openHome(candidates, fetcher, signal);
      await checkTarget(path.join(outRoot, siteDir(new URL(home.url), options.name)), force);
      if (everyPage) {
        await rm(work, { recursive: true, force: true });
        keep = false;
        await lock(work);
      }
    }
    const saved = await store.open();
    const first = saved.find((s): s is SavedPage => 'id' in s);
    if (!home && !first) throw new Error(`The stopped run of ${name} has no usable pages. Start over with --force.`);
    const site = new URL(home?.url ?? first!.url);
    const dir = path.join(outRoot, siteDir(site, options.name));
    await checkTarget(dir, force);
    const info = { source: candidates[0]!, options, access: accessKinds(access), startedAt: new Date().toISOString() };
    if (everyPage) await writeRun(work, info);
    isReady = true;
    log(resume ? `Resuming ${site.href} with ${saved.filter((s) => 'id' in s).length} saved page(s)` : `Cloning ${site.href}`, 'info');
    if (!options.wholeSite && site.pathname.lastIndexOf('/') > 0) {
      log(`Staying inside ${new URL('.', site).pathname}`, 'info');
    }

    const isLoggedIn = isPrivate(access);
    let found = 0;
    const crawl = await crawlSite({
      home,
      saved,
      site,
      options,
      isLoggedIn,
      fetcher,
      store,
      signal,
      hooks: {
        ...hooks,
        progress: (p) => {
          visited = p.pages;
          found = p.found;
          left = p.found - p.pages;
          hooks.progress?.(p);
        },
      },
    });
    signal.throwIfAborted();
    visited = crawl.pages.length;
    left = crawl.unvisited;
    for (const { rule, count, example } of crawl.traps) log(`${rule}: ${count} link(s) not followed, such as ${example}`, 'warn');

    const built = path.join(work, 'site');
    const files = path.join(work, 'files');
    await rm(built, { recursive: true, force: true });
    await rm(path.join(files, 'assets/css'), { recursive: true, force: true });
    await mkdir(built, { recursive: true });

    let done = 0;
    let total = 0;
    let pace = new Pace();
    const pageBytes = crawl.pages.reduce((sum, p) => sum + p.bytes, 0);
    const report = (phase: Progress['phase']) =>
      hooks.progress?.({
        phase,
        done,
        total,
        pages: crawl.pages.length,
        found,
        failed: crawl.failed.length,
        duplicates: crawl.duplicates,
        assets: assetStore.stats.saved,
        bytes: pageBytes + assetStore.stats.bytes,
        perMinute: pace.rate === null ? null : Math.round(pace.rate * 60),
        secondsLeft: pace.secondsFor(total - done),
      });
    const assetStore = new AssetStore(fetcher, files, options, () => report('building'));
    assets = assetStore;
    if (everyPage) await assetStore.resume(path.join(work, 'assets.jsonl'));
    const finished = (phase: Progress['phase']) => {
      done++;
      pace.tick();
      report(phase);
    };
    const isFile = (url: URL) => sameSite(url, site, options.subdomains) && !looksLikePage(url) && !(isLoggedIn && isRisky(url));
    const templates: Manifest['templates'] = [];
    let partials: SharedPart[] = [];

    if (everyPage) {
      total = crawl.pages.length;
      report('building');
      const names = new PageFiles(site);
      const fileOf = new Map(crawl.pages.map((page) => [page, names.add(page.url)] as const));
      const links: Links = { page: createLinker(crawl.aliases, fileOf, site, options, () => undefined), isFile };
      for (const page of crawl.pages) templates.push({ file: fileOf.get(page)!, title: page.title, source: page.url, pages: [page.url] });
      const queue = crawl.pages.values();
      const worker = async (isOver: () => boolean) => {
        for (const page of queue) {
          if (isOver()) return;
          signal.throwIfAborted();
          const file = fileOf.get(page)!;
          const input = { html: await store.html(page.id), url: page.url, rendered: page.rendered };
          const html = await buildTemplate(input, options, assetStore, links, path.posix.dirname(file).replace(/^\.$/, ''));
          await mkdir(path.dirname(path.join(built, file)), { recursive: true });
          await writeFile(path.join(built, file), options.format ? await prettify(html, 'html') : html);
          finished('building');
        }
      };
      await runWorkers(options.concurrency, worker);
    } else {
      const layouts = groupLayouts(crawl.pages, options.similarity);
      const names = nameLayouts(layouts, crawl.known);
      log(`Found ${layouts.length} layout(s) in ${crawl.pages.length} page(s)`, 'info');
      total = layouts.length;
      report('building');
      const fileOf = new Map<Page, string>();
      layouts.forEach(({ members }, i) => {
        for (const page of members) fileOf.set(page, `${names[i]}.html`);
      });
      const links: Links = { page: createLinker(crawl.aliases, fileOf, site, options, siblingTemplate(fileOf, crawl.pages[0]!)), isFile };
      const html = new Map<string, string>();
      for (const { representative, members } of layouts) {
        signal.throwIfAborted();
        const file = fileOf.get(representative)!;
        const input = { html: await store.html(representative.id), url: representative.url, rendered: representative.rendered };
        html.set(file, await buildTemplate(input, options, assetStore, links));
        templates.push({ file, title: representative.title, source: representative.url, pages: members.map((m) => m.url) });
        log(`${file}: ${members.length} page(s), from ${representative.url}`, 'info');
        finished('building');
      }
      const parts = extractPartials(html);
      partials = parts.partials;
      if (partials.length) await mkdir(path.join(built, 'partials'), { recursive: true });
      for (const [file, text] of [...html, ...parts.files]) {
        signal.throwIfAborted();
        await writeFile(path.join(built, file), options.format ? await prettify(text, 'html') : text);
      }
    }
    await assetStore.drain();
    signal.throwIfAborted();

    // Kept while there is more to visit, so a higher limit can continue from here.
    keep = everyPage && Boolean(crawl.stopped);
    if (await exists(files)) {
      // On disks that support it, the copy shares its space with the original.
      await cp(files, built, { recursive: true, mode: constants.COPYFILE_FICLONE });
      for (const file of assetStore.leftovers) await rm(path.join(built, file), { force: true });
    }

    const needServer = await bundleModules(
      built,
      templates.map((t) => t.file),
      options.concurrency,
      signal,
    );
    if (needServer) log(`${needServer} page(s) have scripts that only run from the panel or a web server, not from the folder`, 'warn');

    if (options.runScripts) {
      const all = await Promise.all(
        templates.map(async (t) => ((await readFile(path.join(built, t.file), 'utf8')).includes('<script') ? t : null)),
      );
      const pages = all.filter((t) => t !== null);
      done = 0;
      total = pages.length;
      pace = new Pace();
      report('checking');
      assetStore.moveTo(built);
      const count = await saveRequested({
        root: built,
        pages,
        fetcher,
        assets: assetStore,
        concurrency: options.concurrency,
        signal,
        isAllowed: (url) => sameSite(url, site, options.subdomains) && !(isLoggedIn && isRisky(url)),
        onDone: () => finished('checking'),
      });
      signal.throwIfAborted();
      if (count === null) log('Scripts were not run, because no browser could be started', 'warn');
      else log(`${count} more file(s) found by running scripts`, 'info');
    }

    if (options.thumbnails) {
      // With every page saved, one picture for the list of sites is enough.
      const shown = everyPage ? templates.slice(0, 1) : templates;
      done = 0;
      total = shown.length;
      pace = new Pace();
      report('capturing');
      const shots = path.join(built, THUMBNAILS);
      await mkdir(shots, { recursive: true });
      const thumb = (file: string) => file.replaceAll('/', '-').replace(/html$/, 'jpg');
      await fetcher.screenshots(
        shown.map((t) => ({ from: path.join(built, t.file), to: path.join(shots, thumb(t.file)) })),
        () => finished('capturing'),
      );
      for (const t of shown) if (await exists(path.join(shots, thumb(t.file)))) t.thumbnail = `${THUMBNAILS}/${thumb(t.file)}`;
    }

    const { saved: savedAssets, bytes, skipped, failed } = assetStore.stats;
    if (skipped) log(`${skipped} file(s) left on the live site, as set in the options`, 'info');
    if (failed.length) log(`${failed.length} asset(s) could not be saved and still point to the live site (see mimic.json)`, 'warn');
    const { stopped, unvisited, tooDeep, duplicates } = crawl;
    const manifest: Manifest = {
      source: site.href,
      createdAt: new Date().toISOString(),
      options,
      ...(accessKinds(access).length ? { access: accessKinds(access) } : {}),
      templates,
      partials,
      stats: {
        pages: crawl.pages.length,
        assets: savedAssets,
        bytes,
        skipped,
        ...(stopped ? { stopped } : {}),
        unvisited,
        tooDeep,
        duplicates,
      },
      ...(crawl.traps.length ? { traps: crawl.traps } : {}),
      failedPages: crawl.failed,
      failedAssets: failed,
    };
    await writeFile(path.join(built, 'mimic.json'), JSON.stringify(manifest, null, 2) + '\n');
    const notice = describeStop(manifest.stats, options);
    if (notice) log(notice + (keep ? ' Raise the limit and resume (--resume) to continue.' : ''), 'warn');

    // Swapped in only now, so a failed or cancelled run leaves the old copy alone.
    await checkTarget(dir, force);
    await rm(dir, { recursive: true, force: true });
    await rename(built, dir);
    if (keep) await writeRun(work, { ...info, stoppedAt: manifest.createdAt, pages: visited, left: unvisited });
    done = total;
    report('done');
    isReady = false;
    return { dir, manifest };
  } catch (e) {
    await assets?.drain().catch(() => {}); // nothing may still be writing below
    keep ||= everyPage && isReady && visited > 0;
    if (keep && isReady) {
      const info = { source: candidates[0]!, options, access: accessKinds(access), startedAt: new Date().toISOString() };
      await writeRun(work, {
        ...info,
        stoppedAt: info.startedAt,
        ...(visited ? { pages: visited } : {}),
        ...(left === undefined ? {} : { left }),
      }).catch(() => {});
      log(
        `${visited || 'The'} visited page(s) are kept. Continue with: mimic ${input}${options.name ? ` --name "${options.name}"` : ''} --resume`,
        'warn',
      );
    }
    throw e;
  } finally {
    await fetcher.close();
    if (keep) await unlock(work);
    else await rm(work, { recursive: true, force: true });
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

/**
 * For pages that were not visited: the template nearly all visited siblings use, if
 * there is one. A folder of different designs says nothing about its other pages.
 */
function siblingTemplate(fileOf: Map<Page, string>, home: Page): (url: URL) => string | undefined {
  const bySection = new Map<string, Map<string, number>>();
  for (const [page, file] of fileOf) {
    if (page === home) continue;
    const section = sectionOf(page.url);
    const counts = bySection.get(section) ?? new Map<string, number>();
    counts.set(file, (counts.get(file) ?? 0) + 1);
    bySection.set(section, counts);
  }
  return (url) => {
    const counts = bySection.get(sectionOf(canonical(url)));
    if (!counts) return undefined;
    const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
    return total < 2 ? undefined : [...counts].find(([, n]) => n / total >= 0.8)?.[0];
  };
}

/**
 * Maps a link to the local file for its target. A page that was not visited gets
 * the `guess`, then the same page without its parameters (a sorted or filtered
 * list), then "#". Returns null for links that leave the clone.
 */
function createLinker(
  aliases: Map<string, Page>,
  fileOf: Map<Page, string>,
  site: URL,
  options: Options,
  guess: (url: URL) => string | undefined,
): Links['page'] {
  return (url) => {
    const page = aliases.get(pageKey(url.href));
    if (page) return fileOf.get(page)! + url.hash;
    if (!inScope(url, site, options) || !looksLikePage(url)) return null;
    const guessed = guess(url);
    if (guessed) return guessed;
    const plain = url.search ? aliases.get(pageKey(url.origin + url.pathname)) : undefined;
    return plain ? fileOf.get(plain)! : '#';
  };
}
