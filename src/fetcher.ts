import { pathToFileURL } from 'node:url';
import { type CheerioAPI, load, loadBuffer } from 'cheerio';
import type { Browser, BrowserContext } from 'playwright';
import type { Options } from './config.ts';

export class HttpError extends Error {}

export interface Fetched {
  url: string;
  contentType: string;
  body: Buffer;
}

export interface FetchedPage {
  url: string;
  html: string;
  rendered: boolean;
}

/** A delay that ends early, by throwing, when the run is cancelled. */
export const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done, fail) => {
    signal.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timer);
      fail(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      done();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

export class Fetcher {
  private options: Options;
  private signal: AbortSignal;
  private warn: (message: string) => void;
  private browser?: Promise<Browser>;
  private context?: Promise<BrowserContext | null>;

  constructor(options: Options, signal: AbortSignal, warn: (message: string) => void) {
    this.options = options;
    this.signal = signal;
    this.warn = warn;
  }

  /** GET with a size cap, retrying when the server is busy or the connection drops. */
  async get(url: string, maxBytes: number, accept = '*/*'): Promise<Fetched> {
    for (let attempt = 0; ; attempt++) {
      let wait = 500 * 2 ** attempt;
      try {
        const res = await fetch(url, {
          headers: { 'user-agent': this.options.userAgent, accept },
          signal: AbortSignal.any([this.signal, AbortSignal.timeout(this.options.timeout)]),
        });
        if (res.ok) {
          return { url: res.url || url, contentType: res.headers.get('content-type') ?? '', body: await readCapped(res, maxBytes) };
        }
        await res.body?.cancel();
        const retryable = res.status === 429 || res.status === 502 || res.status === 503;
        if (!retryable || attempt >= 2) throw new HttpError(`HTTP ${res.status}`);
        wait = Math.min(Number(res.headers.get('retry-after')) * 1000 || wait, 30_000);
      } catch (e) {
        this.signal.throwIfAborted();
        if (e instanceof HttpError) throw e;
        if ((e as Error).name === 'TimeoutError') throw new Error('Timed out');
        if (attempt >= 2) throw new Error((e as any).cause?.code ?? (e as Error).message);
      }
      await sleep(wait, this.signal);
    }
  }

  /** Fetches a page, or returns null if the URL is not HTML. */
  async page(url: string): Promise<FetchedPage | null> {
    if (this.options.render === 'browser') {
      const context = await this.getContext();
      if (!context) throw new Error('No browser available');
      return this.render(context, url);
    }
    const res = await this.get(url, 20 * 1024 * 1024, 'text/html,application/xhtml+xml');
    if (!/html/i.test(res.contentType)) return null;
    const charset = /charset=["']?([^\s;"']+)/i.exec(res.contentType)?.[1];
    const $ = loadBuffer(res.body, charset ? { encoding: { transportLayerEncodingLabel: charset } } : {});
    if (this.options.render === 'auto' && needsJavaScript($)) {
      const context = await this.getContext();
      if (context) return this.render(context, res.url);
    }
    return { url: res.url, html: $.html(), rendered: false };
  }

  async close(): Promise<void> {
    await (await this.browser?.catch(() => null))?.close();
  }

  /** Screenshots local HTML files with the network off. Skipped when there is no browser. */
  async screenshots(files: { from: string; to: string }[], onDone: () => void): Promise<void> {
    await this.getContext().catch(() => null);
    const browser = await this.browser?.catch(() => null);
    if (!browser || !files.length) return;
    const context = await browser.newContext({ offline: true, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 0.5 });
    const queue = [...files];
    const worker = async () => {
      for (let file = queue.shift(); file; file = queue.shift()) {
        this.signal.throwIfAborted();
        const page = await context.newPage();
        try {
          await page.goto(pathToFileURL(file.from).href, { waitUntil: 'load', timeout: 10_000 });
          await page.screenshot({ path: file.to, type: 'jpeg', quality: 75, timeout: 10_000 });
        } catch {
          this.signal.throwIfAborted(); // a missing thumbnail is not worth failing the run
        } finally {
          await page.close().catch(() => {});
        }
        onDone();
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    await context.close();
  }

  private getContext(): Promise<BrowserContext | null> {
    return (this.context ??= this.launch());
  }

  private async launch(): Promise<BrowserContext | null> {
    const { chromium } = await import('playwright');
    // Falls back to an installed Chrome when Playwright's own Chromium is missing.
    this.browser = chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }));
    try {
      const browser = await this.browser;
      return await browser.newContext({
        userAgent: this.options.userAgent,
        viewport: { width: 1440, height: 900 },
        serviceWorkers: 'block',
      });
    } catch {
      const hint = 'Could not start a browser. Run: npx playwright install chromium';
      if (this.options.render === 'browser') throw new Error(hint);
      this.warn(`${hint}. Pages that need JavaScript will be incomplete.`);
      return null;
    }
  }

  private async render(context: BrowserContext, url: string): Promise<FetchedPage | null> {
    const page = await context.newPage();
    const onAbort = () => void page.close().catch(() => {});
    this.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await page.goto(url, { waitUntil: 'load', timeout: this.options.timeout });
      if (res && !res.ok()) throw new HttpError(`HTTP ${res.status()}`);
      if (res && !/html/i.test(res.headers()['content-type'] ?? 'text/html')) return null;
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
      await page.evaluate(scrollThrough);
      await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
      await page.evaluate(inlineRuntimeStyles);
      return { url: page.url(), html: await page.content(), rendered: true };
    } catch (e) {
      this.signal.throwIfAborted();
      throw e instanceof HttpError ? e : new Error((e as Error).message.split('\n')[0]);
    } finally {
      this.signal.removeEventListener('abort', onAbort);
      await page.close().catch(() => {});
    }
  }
}

async function readCapped(res: Response, maxBytes: number): Promise<Buffer> {
  const tooBig = () => new HttpError(`Larger than ${Math.round(maxBytes / 1024 / 1024)} MB`);
  if (Number(res.headers.get('content-length')) > maxBytes) {
    await res.body?.cancel();
    throw tooBig();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (res.body) {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > maxBytes) throw tooBig();
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks);
}

/** True when the HTML is an empty shell that a script is expected to fill. */
export function needsJavaScript($: CheerioAPI): boolean {
  if (!$('script').length) return false;
  const body = load($('body').html() ?? '');
  body('script,style,noscript,template').remove();
  const text = body('body').text().replace(/\s+/g, ' ').trim();
  const emptyMount = body('#root,#app,#__next,#__nuxt,#svelte,app-root')
    .toArray()
    .some((el) => !body(el).text().trim() && !body(el).find('img,video,canvas').length);
  return (emptyMount && text.length < 1000) || (text.length < 50 && !body('img,video,picture').length);
}

// The two functions below run inside the page.

/** Triggers lazy loading, giving up after 30 screens on endless pages. */
async function scrollThrough(): Promise<void> {
  for (let i = 0, y = 0; i < 30 && y < document.documentElement.scrollHeight; i++, y += innerHeight) {
    scrollTo(0, y);
    await new Promise((r) => setTimeout(r, 80));
  }
  scrollTo(0, 0);
}

/** CSS-in-JS libraries add rules that never appear in the HTML; write them out. */
function inlineRuntimeStyles(): void {
  const text = (sheet: CSSStyleSheet) => [...sheet.cssRules].map((r) => r.cssText).join('\n');
  for (const style of document.querySelectorAll('style')) {
    if (!style.textContent?.trim() && style.sheet?.cssRules.length) style.textContent = text(style.sheet);
  }
  for (const sheet of document.adoptedStyleSheets) {
    const style = document.createElement('style');
    style.textContent = text(sheet);
    document.head.append(style);
  }
}
