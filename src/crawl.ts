import { load } from 'cheerio';
import robotsParserModule from 'robots-parser';
import { isRisky } from './access.ts';
import type { Options } from './config.ts';
import type { Hooks, Manifest } from './engine.ts';
import { ConnectionError, type FetchedPage, type Fetcher, sleep } from './fetcher.ts';
import { type Fingerprint, fingerprint, type PageKind, pageKind } from './layout.ts';
import { Pace, runWorkers } from './pace.ts';
import type { PageStore, Saved, SavedPage } from './store.ts';
import { contentOf, type Trap, TrapGuard } from './traps.ts';
import { canonical, inScope, looksLikePage, pageFilter, pageKey, resolve, sameSite, sectionOf } from './url.ts';

// The package is CommonJS and its types do not describe the default export correctly.
const robotsParser = robotsParserModule as unknown as (
  url: string,
  body: string,
) => {
  isAllowed(url: string, ua: string): boolean | undefined;
  getCrawlDelay(ua: string): number | undefined;
  getSitemaps(): string[];
};

const ROBOTS_AGENT = 'SiteMimic';
const MAX_QUEUE = 200_000;

export interface Page extends SavedPage {
  kind: PageKind;
  fingerprint: Fingerprint;
}

export interface Crawl {
  pages: Page[];
  /** Every URL key that led to a page, including redirects and copies. */
  aliases: Map<string, Page>;
  failed: Manifest['failedPages'];
  known: string[];
  /** Which limit ended the crawl, if one did. */
  stopped?: 'pages' | 'time' | 'failures';
  /** Pages found but not visited because of that limit. */
  unvisited: number;
  /** Pages found beyond the link depth. */
  tooDeep: number;
  duplicates: number;
  traps: Trap[];
}

interface Item {
  url: string;
  depth: number;
}

/** Serves the least-visited section first, so 1,000 blog posts cannot crowd out other layouts. */
class Queue {
  size = 0;
  private requested: Item[] = [];
  private sections = new Map<string, { visits: number; items: Item[]; head: number }>();

  push(item: Item, requested = false): void {
    this.size++;
    if (requested) return void this.requested.push(item);
    const name = sectionOf(item.url);
    const section = this.sections.get(name) ?? { visits: 0, items: [], head: 0 };
    section.items.push(item);
    this.sections.set(name, section);
  }

  take(): (Item & { requested: boolean }) | null {
    const first = this.requested.shift();
    if (first) {
      this.size--;
      return { ...first, requested: true };
    }
    let best: { visits: number; items: Item[]; head: number } | undefined;
    let bestScore = Infinity;
    for (const section of this.sections.values()) {
      const item = section.items[section.head];
      const score = item ? section.visits * 100 + item.depth : Infinity;
      if (score < bestScore) {
        best = section;
        bestScore = score;
      }
    }
    if (!best) return null;
    const item = best.items[best.head++]!;
    if (best.head > 1000) {
      best.items = best.items.slice(best.head);
      best.head = 0;
    }
    best.visits++;
    this.size--;
    return { ...item, requested: false };
  }
}

export interface CrawlInput {
  /** The start page, or null when it is among the saved ones. */
  home: FetchedPage | null;
  saved: Saved[];
  site: URL;
  options: Options;
  isLoggedIn: boolean;
  fetcher: Fetcher;
  store: PageStore;
  signal: AbortSignal;
  hooks: Hooks;
}

export async function crawlSite({ home, saved, site, options, isLoggedIn, fetcher, store, signal, hooks }: CrawlInput): Promise<Crawl> {
  const log = hooks.log ?? (() => {});
  const everyPage = options.save === 'pages';
  const maxPages = options.maxPages || Infinity;
  // "No limit" is a request for everything, so it covers the link depth too.
  const maxDepth = options.maxPages ? options.maxDepth : Infinity;
  const pages: Page[] = [];
  const failed: Manifest['failedPages'] = [];
  const aliases = new Map<string, Page>();
  const byContent = new Map<string, Page>();
  const seen = new Set<string>();
  const deep = new Set<string>();
  const queue = new Queue();
  /** Pages that failed because of the connection, for one more try at the end. */
  const later: (Item & { requested: boolean; again: true })[] = [];
  const guard = new TrapGuard(options.trapGuard);
  const pace = new Pace();
  let dropped = 0;
  let duplicates = 0;
  let bytes = 0;
  let active = 0;
  let attempts = 0;
  let nextSlot = 0;
  const deadline = options.maxMinutes ? Date.now() + options.maxMinutes * 60_000 : Infinity;
  const matches = pageFilter(options);
  const wanted = (url: URL) => inScope(url, site, options) && matches(url) && !(isLoggedIn && isRisky(url));

  const text = (url: string) =>
    fetcher.get(url, 50 * 1024 * 1024).then(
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
  if (!allowed(site.href)) {
    throw new Error(
      'robots.txt does not allow cloning this site. If you have permission, turn off "respect robots.txt" (--ignore-robots).',
    );
  }
  const delay = options.respectRobots
    ? Math.max(options.delay, Math.min((robots.getCrawlDelay(ROBOTS_AGENT) ?? 0) * 1000, 30_000))
    : options.delay;

  /** Some sites still link or redirect to http:// on the same host; treat it as one site. */
  const sameScheme = (href: string | URL) => {
    const url = new URL(href);
    if (url.host === site.host) url.protocol = site.protocol;
    return url;
  };

  const enqueue = (url: URL, depth: number) => {
    if (!wanted(url) || !looksLikePage(url)) return;
    const href = canonical(sameScheme(url));
    const key = pageKey(href);
    if (seen.has(key)) return;
    if (depth > maxDepth) return void deep.add(key);
    seen.add(key);
    if (!allowed(href) || !guard.admits(new URL(href))) return;
    if (queue.size >= MAX_QUEUE) dropped++;
    else queue.push({ url: href, depth });
  };

  const report = () => {
    const found = pages.length + active + queue.size + later.length;
    const total = Math.min(maxPages, found);
    const seconds = pace.secondsFor(total - pages.length);
    hooks.progress?.({
      phase: 'crawling',
      done: pages.length,
      total,
      pages: pages.length,
      found,
      failed: failed.length,
      duplicates,
      assets: 0,
      bytes,
      perMinute: pace.rate === null ? null : Math.round(pace.rate * 60),
      secondsLeft: seconds === null ? null : Math.min(seconds, Math.max(0, Math.ceil((deadline - Date.now()) / 1000))),
    });
  };

  const register = (page: Page) => {
    pages.push(page);
    bytes += page.bytes;
    const key = pageKey(page.url);
    seen.add(key).add(pageKey(page.requested));
    aliases.set(key, page).set(pageKey(page.requested), page);
    if (page.hash) byContent.set(page.hash, page);
    guard.visited(new URL(page.url), page.signature);
    for (const link of page.links) {
      const url = resolve(link, page.url);
      if (url) enqueue(url, page.depth + 1);
    }
  };

  /** Updates everything in memory before the first await, so parallel workers cannot add a page twice. */
  const add = async (result: FetchedPage, requested: string, depth: number): Promise<void> => {
    const url = sameScheme(result.url).href;
    const same = aliases.get(pageKey(url));
    if (same) {
      aliases.set(pageKey(requested), same);
      return store.saveAlias({ alias: requested, of: same.url, duplicate: false, signature: null });
    }
    const $ = load(result.html);
    const { hash, signature } = contentOf($);
    const copy = hash ? byContent.get(hash) : undefined;
    if (copy) {
      // Its links are not followed: endless addresses often show one page over and over.
      duplicates++;
      seen.add(pageKey(url));
      aliases.set(pageKey(url), copy).set(pageKey(requested), copy);
      guard.visited(new URL(url), signature);
      log(`Same content as ${copy.url}: ${url}`, 'info');
      await store.saveAlias({ alias: requested, of: copy.url, duplicate: true, signature });
      if (url !== requested) await store.saveAlias({ alias: url, of: copy.url, duplicate: false, signature: null });
      return;
    }
    const base = resolve($('base[href]').attr('href'), url)?.href ?? url;
    const links = new Set<string>();
    const link = (ref: string | undefined) => {
      const target = resolve(ref, base);
      if (target && sameSite(target, site, options.subdomains)) links.add(canonical(target));
    };
    $('a[href], area[href]').each((_, el) => link($(el).attr('href')));
    if (everyPage) $('iframe[src], frame[src]').each((_, el) => link($(el).attr('src')));
    const page: Page = {
      id: store.newId(),
      url,
      requested,
      depth,
      rendered: result.rendered,
      title: $('title').first().text().trim(),
      links: [...links],
      bytes: Buffer.byteLength(result.html),
      hash,
      signature,
      // Only needed to find layouts.
      kind: everyPage ? 'other' : pageKind($),
      fingerprint: everyPage ? new Map() : fingerprint($),
    };
    register(page);
    log(`Fetched ${url}${page.rendered ? ' (browser)' : ''}`, 'info');
    const { kind: _, fingerprint: __, ...record } = page;
    await store.save(record, result.html);
  };

  // Read first, so a mistake here is reported before any crawling.
  const requested = options.alsoVisit.map((address) => {
    const text = address.trim();
    const url = resolve(/^[a-z\d.-]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(text) ? `${site.protocol}//${text}` : text, site.href);
    if (!url || !sameSite(url, site, options.subdomains)) throw new Error(`Extra page is not on ${site.host}: ${address}`);
    return canonical(sameScheme(url));
  });
  const extra = new Set(requested.map(pageKey));

  // Replaying what was saved finds the remaining links again, under the options of this run.
  for (const s of saved) {
    if ('id' in s) {
      if (pages.length && !wanted(new URL(s.url)) && !extra.has(pageKey(s.requested))) continue;
      if (pages.length < maxPages) register({ ...s, kind: 'other', fingerprint: new Map() });
      continue;
    }
    const page = aliases.get(pageKey(s.of));
    if (!page) continue;
    seen.add(pageKey(s.alias));
    aliases.set(pageKey(s.alias), page);
    if (s.duplicate) duplicates++;
    guard.visited(new URL(s.alias), s.signature);
  }
  if (home) await add(home, home.url, 0);
  report();

  for (const url of requested) {
    if (aliases.has(pageKey(url))) continue;
    seen.add(pageKey(url));
    if (allowed(url)) queue.push({ url, depth: 0 }, true);
    else log(`robots.txt does not allow ${url}`, 'warn');
  }
  const sitemaps = robots.getSitemaps();
  const all = maxPages > 2000;
  for (const url of await readSitemaps(sitemaps.length ? sitemaps : [new URL('/sitemap.xml', site).href], text, all, signal)) {
    const parsed = resolve(url, site.href);
    if (parsed) enqueue(parsed, 1);
  }

  /** The next page still worth visiting. */
  const next = (): (Item & { requested: boolean; again?: true }) | null => {
    for (;;) {
      const item = queue.take() ?? later.shift() ?? null;
      if (!item || item.requested) return item;
      if (!aliases.has(pageKey(item.url)) && !guard.isExhausted(new URL(item.url))) return item;
    }
  };

  const maxAttempts = maxPages * 2 + 20;
  const worker = async (isOver: () => boolean) => {
    while (!isOver()) {
      signal.throwIfAborted();
      if (pages.length >= maxPages || attempts >= maxAttempts || Date.now() >= deadline) return;
      const item = pages.length + active < maxPages ? next() : null;
      if (!item) {
        if (!active) return;
        await new Promise((r) => setTimeout(r, 25));
        continue;
      }
      const { url, depth } = item;
      active++;
      attempts++;
      try {
        const now = Date.now();
        const slot = Math.max(now, nextSlot);
        nextSlot = slot + delay;
        if (slot > now) await sleep(slot - now, signal);
        let page: FetchedPage | null = null;
        try {
          page = await fetcher.page(url);
        } catch (e) {
          signal.throwIfAborted();
          const error = (e as Error).message;
          if (e instanceof ConnectionError && !item.again) {
            later.push({ ...item, again: true });
            log(`Will try again later: ${url}: ${error}`, 'warn');
          } else {
            failed.push({ url, error });
            log(`Skipped ${url}: ${error}`, 'warn');
          }
        }
        if (page) {
          const target = new URL(page.url);
          // Outside the try above: a full disk must end the run, not skip a page.
          if (item.requested ? sameSite(target, site, options.subdomains) : wanted(target)) await add(page, url, depth);
        }
      } finally {
        active--;
        pace.tick();
      }
      report();
    }
  };
  await runWorkers(options.concurrency, worker);

  let unvisited = dropped;
  while (next()) unvisited++;
  let stopped: Crawl['stopped'];
  if (unvisited)
    stopped = pages.length >= maxPages ? 'pages' : Date.now() >= deadline ? 'time' : attempts >= maxAttempts ? 'failures' : 'pages';
  // Parallel fetches finish in any order; sorting makes results repeatable.
  const [first, ...rest] = pages;
  rest.sort((a, b) => a.depth - b.depth || (a.url < b.url ? -1 : 1));
  return {
    pages: [first!, ...rest],
    aliases,
    failed,
    known: [...seen].map((key) => `${site.protocol}//${key}`),
    ...(stopped ? { stopped } : {}),
    unvisited,
    tooDeep: [...deep].filter((key) => !seen.has(key)).length,
    duplicates,
    traps: guard.traps,
  };
}

async function readSitemaps(urls: string[], text: (url: string) => Promise<string>, all: boolean, signal: AbortSignal): Promise<string[]> {
  const [maxFiles, maxUrls] = all ? [2000, MAX_QUEUE] : [20, 10_000];
  const found: string[] = [];
  const todo = [...new Set(urls)].slice(0, maxFiles);
  for (let i = 0; i < todo.length && i < maxFiles && found.length < maxUrls; i++) {
    const $ = load(await text(todo[i]!), { xml: true });
    signal.throwIfAborted();
    $('sitemap > loc').each((_, el) => {
      const url = $(el).text().trim();
      if (!todo.includes(url)) todo.push(url);
    });
    $('url > loc').each((_, el) => void found.push($(el).text().trim()));
  }
  return found.slice(0, maxUrls);
}
