import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { AssetStore } from './assets.ts';
import type { Fetcher } from './fetcher.ts';
import { runWorkers } from './pace.ts';
import { looksLikePage } from './url.ts';

/** A made-up address for the clone, so that a request that leaves its folder can be told apart. */
const ORIGIN = 'http://mimic.localhost';
const PREFIX = '/clone/';

const isFile = (file: string) =>
  stat(file).then(
    (s) => s.isFile(),
    () => false,
  );

export interface RequestedInput {
  /** The finished clone. */
  root: string;
  pages: { file: string; source: string }[];
  fetcher: Fetcher;
  assets: AssetStore;
  concurrency: number;
  signal: AbortSignal;
  /** Whether a file at this live address may be fetched. */
  isAllowed: (url: URL) => boolean;
  onDone: () => void;
}

/**
 * Opens the pages of a finished clone in a browser and saves the files their
 * scripts ask for, in the place where the scripts look for them. Only the clone
 * is opened: requests to other sites are blocked. Returns the number of files
 * saved, or null when there is no browser.
 */
export async function saveRequested(input: RequestedInput): Promise<number | null> {
  const { fetcher, assets, concurrency, signal, isAllowed, onDone } = input;
  const root = path.resolve(input.root);
  const context = await fetcher.localContext();
  if (!context) return null;
  const close = () => void context.close().catch(() => {});
  signal.addEventListener('abort', close, { once: true });
  const tried = new Map<string, Promise<boolean>>();
  let count = 0;

  const save = (file: string, url: URL): Promise<boolean> => {
    let saved = tried.get(file);
    if (!saved) {
      saved = assets.place(url.href, file).then((ok) => {
        if (ok) count++;
        return ok;
      });
      tried.set(file, saved);
    }
    return saved;
  };

  const queue = input.pages.values();
  const worker = async (isOver: () => boolean) => {
    for (const { file: pageFile, source } of queue) {
      if (isOver()) return;
      signal.throwIfAborted();
      const page = await context.newPage();
      try {
        await page.route('**/*', async (route) => {
          const request = route.request();
          const url = new URL(request.url());
          let file = '';
          try {
            if (url.origin === ORIGIN && url.pathname.startsWith(PREFIX)) file = decodeURIComponent(url.pathname.slice(PREFIX.length));
          } catch {}
          const target = path.join(root, file);
          if (!file || request.method() !== 'GET' || file.includes('\0') || !target.startsWith(root + path.sep)) return route.abort();
          if (await isFile(target)) return route.fulfill({ path: target });
          // Scripts name files from where the page is, so the same steps from its live address lead to the original.
          const steps = path.posix.relative(path.posix.dirname(pageFile), file);
          const live = new URL(steps.split('/').map(encodeURIComponent).join('/'), source);
          const wanted = request.frame() === page.mainFrame() && !request.isNavigationRequest() && !looksLikePage(live) && isAllowed(live);
          if (wanted && (await save(file, live))) return route.fulfill({ path: target });
          return route.fulfill({ status: 404, body: '' });
        });
        await fetcher.visit(page, `${ORIGIN}${PREFIX}${pageFile.split('/').map(encodeURIComponent).join('/')}`);
      } catch {
        signal.throwIfAborted(); // a page that does not open has nothing more to tell
      } finally {
        await page.close().catch(() => {});
      }
      onDone();
    }
  };
  try {
    await runWorkers(concurrency, worker);
    await Promise.all(tried.values());
  } finally {
    signal.removeEventListener('abort', close);
    await context.close().catch(() => {});
  }
  return count;
}
