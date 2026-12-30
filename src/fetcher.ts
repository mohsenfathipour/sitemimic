import { pathToFileURL } from 'node:url';
import { type CheerioAPI, load, loadBuffer } from 'cheerio';
import type { Browser, BrowserContext, LaunchOptions, Page, Route } from 'playwright';
import type { ProxyAgent } from 'undici';
import { type Access, addAccess, basic, isPrivate, isTrusted } from './access.ts';
import type { Options } from './config.ts';

/** What to do when no browser can be started. The desktop app says something else. */
export const BROWSER = { hint: 'Could not start a browser. Run: npx playwright install chromium' };

/** Starts Playwright's own Chromium, or else an installed Chrome or Edge. */
async function launchAny(options: LaunchOptions = {}): Promise<Browser> {
  const { chromium } = await import('playwright');
  return chromium
    .launch(options)
    .catch(() => chromium.launch({ ...options, channel: 'chrome' }))
    .catch(() => chromium.launch({ ...options, channel: 'msedge' }));
}

/** Whether a browser can be started, found out by starting one. */
export async function hasBrowser(): Promise<boolean> {
  const browser = await launchAny().catch(() => null);
  await browser?.close();
  return browser !== null;
}

const PAGE_TYPES = 'text/html,application/xhtml+xml';

export class HttpError extends Error {}
/** The request got no answer, so it may well work later. */
export class ConnectionError extends Error {}

/** What a request reports when this computer has no network. */
const OFFLINE_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH']);
/** How often to look for the connection, and when to stop waiting, in milliseconds. */
export const OFFLINE = { poll: 3000, limit: 600_000 };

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
  private access: Access;
  private start: URL;
  private proxyAgent?: ProxyAgent;
  /** When the speed limit allows the next data. */
  private freeAt = 0;
  /** Hosts that have answered. */
  private reached = new Set<string>();
  private offlineSince = 0;
  private browser?: Promise<Browser>;
  private context?: Promise<BrowserContext | null>;

  /** `start` is the address of the site, the only place `access` may be sent to. */
  constructor(options: Options, access: Access, start: URL, signal: AbortSignal, warn: (message: string) => void) {
    this.access = access;
    this.start = start;
    this.options = options;
    this.signal = signal;
    this.warn = warn;
  }

  /** Sends one request, following redirects itself so access details never reach another site. */
  private async send(address: string, init: { method?: string; headers?: HeadersInit; body?: Buffer | null }, signal: AbortSignal) {
    let url = new URL(address);
    let { method = 'GET', body = null } = init;
    for (let hop = 0; hop <= 10; hop++) {
      const headers = new Headers(init.headers);
      headers.set('user-agent', this.options.userAgent);
      if (this.options.language) headers.set('accept-language', this.options.language);
      if (isTrusted(url, this.start)) addAccess(headers, this.access);
      else if (hop > 0) for (const name of ['authorization', 'cookie']) headers.delete(name);
      const res = await this.fetch(url.href, { method, headers, body: body as BodyInit | null, signal, redirect: 'manual' });
      const location = res.headers.get('location');
      if (![301, 302, 303, 307, 308].includes(res.status) || !location) return { res, url: url.href };
      await res.body?.cancel();
      url = new URL(location, url);
      if (!/^https?:$/.test(url.protocol)) throw new HttpError('Redirected to an unsupported address');
      if (res.status <= 303 && method !== 'HEAD') {
        method = 'GET';
        body = null;
      }
    }
    throw new HttpError('Too many redirects');
  }

  /** Node's fetch cannot use a proxy, so undici is loaded when there is one. */
  private async fetch(url: string, init: RequestInit): Promise<Response> {
    const { proxy } = this.options;
    if (!proxy) return fetch(url, init);
    const undici = await import('undici');
    const { proxyUsername, proxyPassword } = this.access;
    this.proxyAgent ??= new undici.ProxyAgent({
      uri: proxy,
      proxyTunnel: false,
      ...(proxyUsername ? { token: basic(proxyUsername, proxyPassword) } : {}),
    });
    const headers = Object.fromEntries(new Headers(init.headers));
    try {
      return (await undici.fetch(url, { ...init, headers, dispatcher: this.proxyAgent } as never)) as unknown as Response;
    } catch (e) {
      // undici reports a refused proxy login as an invalid argument or an aborted request.
      if (/\(407\)/.test(String((e as Error).cause))) throw new HttpError(describeStatus(407));
      throw e;
    }
  }

  /** Reads a body within the size cap and speed limit. `alive` is called as data arrives. */
  private async read(res: Response, maxBytes: number, alive: () => void): Promise<Buffer> {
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
        if (this.options.bandwidth) {
          // All downloads share one timeline, so together they stay under the limit.
          this.freeAt = Math.max(this.freeAt, Date.now()) + (chunk.length / 1024 / this.options.bandwidth) * 1000;
          while (this.freeAt - Date.now() > 0) {
            alive();
            await sleep(Math.min(this.freeAt - Date.now(), 500), this.signal);
          }
        }
        alive();
      }
    }
    return Buffer.concat(chunks);
  }

  /** Runs a request with a timeout that counts silence, not total time, so slow downloads can finish. */
  private async withTimeout<T>(task: (signal: AbortSignal, alive: () => void) => Promise<T>): Promise<T> {
    const idle = new AbortController();
    const expire = () => idle.abort(new DOMException('Timed out', 'TimeoutError'));
    let timer = setTimeout(expire, this.options.timeout);
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(expire, this.options.timeout);
    };
    try {
      return await task(AbortSignal.any([this.signal, idle.signal]), alive);
    } catch (e) {
      throw idle.signal.aborted ? idle.signal.reason : e;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Waits a moment if this computer seems to be offline. Returns false when the
   * address never worked, so it is the site that is missing, or after too long.
   */
  private async waitForConnection(url: string, code: string): Promise<boolean> {
    if (!OFFLINE_CODES.has(code) || !this.reached.has(new URL(url).host)) return false;
    if (!this.offlineSince) {
      this.offlineSince = Date.now();
      this.warn('The connection was lost. Waiting for it to come back.');
    }
    if (Date.now() - this.offlineSince > OFFLINE.limit) return false;
    await sleep(OFFLINE.poll, this.signal);
    return true;
  }

  /** GET with a size cap, retrying when the server is busy or the connection drops. */
  async get(url: string, maxBytes: number, accept = '*/*'): Promise<Fetched> {
    const { retries } = this.options;
    for (let attempt = 0; ; attempt++) {
      let wait = Math.min(500 * 2 ** attempt, 30_000);
      try {
        const result = await this.withTimeout(async (signal, alive) => {
          const { res, url: finalUrl } = await this.send(url, { headers: { accept } }, signal);
          alive();
          this.reached.add(new URL(url).host).add(new URL(finalUrl).host);
          if (this.offlineSince) {
            this.offlineSince = 0;
            this.warn('The connection is back.');
          }
          if (res.ok) {
            return { url: finalUrl, contentType: res.headers.get('content-type') ?? '', body: await this.read(res, maxBytes, alive) };
          }
          await res.body?.cancel();
          const retryable = res.status === 429 || res.status === 502 || res.status === 503;
          if (!retryable || attempt >= retries) throw new HttpError(describeStatus(res.status));
          wait = Math.min(Number(res.headers.get('retry-after')) * 1000 || wait, 30_000);
          return null;
        });
        if (result) return result;
      } catch (e) {
        this.signal.throwIfAborted();
        if (e instanceof HttpError) throw e;
        if ((e as Error).name === 'TimeoutError') throw new ConnectionError('Timed out');
        const code: string = (e as any).cause?.code ?? (e as Error).message;
        if (await this.waitForConnection(url, code)) {
          attempt--;
          continue;
        }
        if (attempt >= retries) throw new ConnectionError(code);
      }
      await sleep(wait, this.signal);
    }
  }

  /** Fetches a page, or returns null if the URL is not HTML. */
  async page(url: string): Promise<FetchedPage | null> {
    if (this.options.render === 'browser') {
      const context = await this.getContext();
      if (!context) throw new Error('No browser available');
      // With access details, same-site requests go through send(), which hides redirects from the browser.
      const target = isPrivate(this.access) ? (await this.get(url, 20 * 1024 * 1024, PAGE_TYPES)).url : url;
      return this.render(context, target);
    }
    const res = await this.get(url, 20 * 1024 * 1024, PAGE_TYPES);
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
    await this.proxyAgent?.destroy();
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

  /** A browser window for the finished clone, without a network. Null when there is no browser. */
  async localContext(): Promise<BrowserContext | null> {
    await this.getContext().catch(() => null);
    const browser = await this.browser?.catch(() => null);
    return browser?.newContext({ offline: true, viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' }) ?? null;
  }

  /** Opens a page and scrolls through it, so that its scripts load what they need. */
  async visit(page: Page, url: string): Promise<void> {
    await page.goto(url, { waitUntil: 'load', timeout: this.options.timeout });
    await page.evaluate(scrollThrough);
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  }

  private getContext(): Promise<BrowserContext | null> {
    return (this.context ??= this.launch());
  }

  private async launch(): Promise<BrowserContext | null> {
    const { proxyUsername: username, proxyPassword: password } = this.access;
    const proxy = this.options.proxy ? { proxy: { server: this.options.proxy, ...(username ? { username, password } : {}) } } : {};
    this.browser = launchAny(proxy);
    try {
      const browser = await this.browser;
      const { language } = this.options;
      const locale = /^[a-z]{2,3}(-[a-z\d]{2,8})*/i.exec(language)?.[0];
      const context = await browser.newContext({
        userAgent: this.options.userAgent,
        viewport: { width: 1440, height: 900 },
        serviceWorkers: 'block',
        ...(locale ? { locale } : {}),
        ...(language ? { extraHTTPHeaders: { 'accept-language': language } } : {}),
      });
      if (isPrivate(this.access)) {
        await context.route('**/*', (route) => this.relay(route));
        // Browsers keep relayed pages away from this machine. A site that runs on it may need its other ports.
        if (/^(localhost|127\.[\d.]+)$/.test(this.start.hostname)) {
          await context.grantPermissions(['local-network-access'], { origin: this.start.origin });
        }
      }
      return context;
    } catch {
      if (this.options.render === 'browser') throw new Error(BROWSER.hint);
      this.warn(`${BROWSER.hint}. Pages that need JavaScript will be incomplete.`);
      return null;
    }
  }

  /**
   * Answers the browser's requests to the site with ones sent from here. Setting
   * headers in the browser instead would also send them to other sites on redirects.
   */
  private async relay(route: Route): Promise<void> {
    const request = route.request();
    if (!URL.canParse(request.url()) || !isTrusted(new URL(request.url()), this.start)) return route.continue();
    try {
      await this.withTimeout(async (signal, alive) => {
        const all = Object.entries(await request.allHeaders()).filter(
          ([name]) => !/^(:|host$|connection$|content-length$|accept-encoding$)/i.test(name),
        );
        const { res } = await this.send(request.url(), { method: request.method(), headers: all, body: request.postDataBuffer() }, signal);
        const body = await this.read(res, 100 * 1024 * 1024, alive);
        const headers = Object.fromEntries(
          [...res.headers].filter(([name]) => !/^(content-encoding|content-length|transfer-encoding|set-cookie)$/.test(name)),
        );
        const cookies = res.headers.getSetCookie();
        if (cookies.length) headers['set-cookie'] = cookies.join('\n');
        await route.fulfill({ status: res.status, headers, body });
      });
    } catch {
      await route.abort().catch(() => {});
    }
  }

  /** The browser downloads by itself, so it gets an equal share of the speed limit per page. */
  private async limitSpeed(context: BrowserContext, page: Page): Promise<void> {
    if (!this.options.bandwidth) return;
    const session = await context.newCDPSession(page);
    const downloadThroughput = (this.options.bandwidth * 1024) / this.options.concurrency;
    await session.send('Network.enable');
    await session.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput, uploadThroughput: -1 });
  }

  private async render(context: BrowserContext, url: string): Promise<FetchedPage | null> {
    const page = await context.newPage();
    const onAbort = () => void page.close().catch(() => {});
    this.signal.addEventListener('abort', onAbort, { once: true });
    try {
      await this.limitSpeed(context, page);
      const res = await page.goto(url, { waitUntil: 'load', timeout: this.options.timeout });
      if (res && !res.ok()) throw new HttpError(describeStatus(res.status()));
      if (res && !/html/i.test(res.headers()['content-type'] ?? 'text/html')) return null;
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
      await page.evaluate(scrollThrough);
      await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
      await page.evaluate(inlineRuntimeStyles);
      return { url: page.url(), html: await page.content(), rendered: true };
    } catch (e) {
      this.signal.throwIfAborted();
      if (e instanceof HttpError) throw e;
      const message = (e as Error).message.split('\n')[0]!;
      throw /net::ERR_|Timeout/.test(message) ? new ConnectionError(message) : new Error(message);
    } finally {
      this.signal.removeEventListener('abort', onAbort);
      await page.close().catch(() => {});
    }
  }
}

function describeStatus(status: number): string {
  if (status === 401) return 'HTTP 401: the site asks for a login, or the login is wrong';
  if (status === 407) return 'HTTP 407: the proxy asks for a login, or the login is wrong';
  return `HTTP ${status}`;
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
