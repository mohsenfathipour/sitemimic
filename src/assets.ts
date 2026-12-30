import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AssetKind, Options } from './config.ts';
import type { Fetched, Fetcher } from './fetcher.ts';
import { prettify } from './format.ts';
import { resolve } from './url.ts';

const FOLDERS: [folder: string, type: RegExp, ext: RegExp][] = [
  ['css', /^text\/css/, /^css$/],
  ['js', /javascript|ecmascript/, /^m?js$/],
  ['img', /^image\//, /^(jpe?g|png|gif|webp|avif|svg|ico|bmp)$/],
  ['fonts', /font/, /^(woff2?|ttf|otf|eot)$/],
  ['media', /^(video|audio)\//, /^(mp[34]|m4[av]|webm|ogg|wav|mov)$/],
];
const EXT_BY_TYPE: Record<string, string> = {
  'text/css': 'css',
  'text/javascript': 'js',
  'application/javascript': 'js',
  'application/x-javascript': 'js',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'font/woff2': 'woff2',
  'font/woff': 'woff',
  'font/ttf': 'ttf',
  'font/otf': 'otf',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
};

const KIND_BY_FOLDER: Record<string, AssetKind> = { img: 'images', fonts: 'fonts', media: 'media', other: 'other' };
const MB = 1024 * 1024;

export interface AssetStats {
  saved: number;
  bytes: number;
  /** Files left on the live site because of the options. */
  skipped: number;
  failed: { url: string; error: string }[];
}

/** Downloads each asset once and hands back its path, relative to the site root. */
export class AssetStore {
  readonly stats: AssetStats = { saved: 0, bytes: 0, skipped: 0, failed: [] };
  private byUrl = new Map<string, Promise<string | null>>();
  private byHash = new Map<string, string>();
  private names = new Set<string>();
  private pending = new Set<Promise<void>>();
  private errors: unknown[] = [];
  private active = 0;
  private waiting: (() => void)[] = [];
  private fetcher: Fetcher;
  private root: string;
  private options: Options;
  private concurrency: number;
  private spent = 0;
  private onSaved: () => void;

  constructor(fetcher: Fetcher, root: string, options: Options, onSaved: () => void) {
    this.fetcher = fetcher;
    this.root = root;
    this.options = options;
    this.concurrency = options.concurrency * 2;
    this.onSaved = onSaved;
  }

  /**
   * Returns the reference to use in a file that sits in `fromDir`. An asset that
   * cannot be fetched keeps its absolute URL and is reported in the stats.
   */
  async localize(ref: string, base: string, fromDir = ''): Promise<string> {
    const url = /^\s*(#|data:|blob:|about:)/i.test(ref) ? null : resolve(ref, base);
    if (!url) return ref;
    const { hash } = url;
    url.hash = '';
    const key = url.href;
    let saved = this.byUrl.get(key);
    if (!saved) this.byUrl.set(key, (saved = this.save(key)));
    const local = await saved;
    return (local ? path.posix.relative(fromDir, local) : key) + hash;
  }

  /** Rewrites every url() and @import in a stylesheet. */
  async css(text: string, base: string, fromDir = ''): Promise<string> {
    const pattern = /\/\*[\s\S]*?\*\/|url\(\s*(?:"([^"]*)"|'([^']*)'|([^"')\s][^)\s]*))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi;
    const parts = await Promise.all(
      [...text.matchAll(pattern)].map(async (m) => {
        const ref = m.slice(1).find((g) => g !== undefined);
        if (!ref || /^\s*(#|data:|blob:|about:)/i.test(ref)) return { m, out: m[0] };
        const local = (await this.localize(ref, base, fromDir)).replace(/["\\\n]/g, encodeURIComponent);
        return { m, out: m[0].startsWith('@') ? `@import "${local}"` : `url("${local}")` };
      }),
    );
    let result = '';
    let at = 0;
    for (const { m, out } of parts) {
      result += text.slice(at, m.index) + out;
      at = m.index + m[0].length;
    }
    return result + text.slice(at);
  }

  /** Waits for files that are still being written, including nested stylesheets. */
  async drain(): Promise<void> {
    while (this.pending.size) await Promise.all(this.pending);
    if (this.errors.length) throw this.errors[0];
  }

  /** Whether the options say to leave a file of this kind, and size if known, on the live site. */
  private isUnwanted(folder: string, bytes = 1): boolean {
    const kind = KIND_BY_FOLDER[folder];
    if (!kind) return false; // CSS and scripts are always saved
    const { skipTypes, maxTotalMb } = this.options;
    return skipTypes.includes(kind) || (maxTotalMb > 0 && this.spent + bytes > maxTotalMb * MB);
  }

  private async save(url: string): Promise<string | null> {
    const rawName = new URL(url).pathname.split('/').pop() ?? '';
    const urlExt = /\.([a-z\d]{1,5})$/i.exec(rawName)?.[1]?.toLowerCase() ?? '';
    const urlFolder = FOLDERS.find(([, , ext]) => ext.test(urlExt))?.[0];
    let file: Fetched;
    try {
      await this.acquire();
      try {
        // Checked before downloading when the name already gives the kind away.
        if (urlFolder && this.isUnwanted(urlFolder)) {
          this.stats.skipped++;
          return null;
        }
        file = await this.fetcher.get(url, this.options.maxAssetMb * MB);
      } finally {
        this.release();
      }
      if (/^text\/html/i.test(file.contentType)) throw new Error('Got an HTML page instead of a file');
    } catch (e) {
      this.stats.failed.push({ url, error: (e as Error).message });
      return null;
    }

    const type = file.contentType.split(';')[0]!.trim().toLowerCase();
    const ext = urlFolder ? urlExt : (EXT_BY_TYPE[type] ?? urlExt);
    const folder = FOLDERS.find(([, t, e]) => (ext ? e.test(ext) : t.test(type)))?.[0] ?? 'other';

    // Relative references depend on where a stylesheet came from, so only
    // byte-identical files from the same directory count as duplicates.
    const origin = folder === 'css' ? new URL('.', file.url).href : '';
    const hash = createHash('sha256').update(origin).update(file.body).digest('hex');
    const duplicate = this.byHash.get(`${folder}:${hash}`);
    if (duplicate) return duplicate;
    if (this.isUnwanted(folder, file.body.length)) {
      this.stats.skipped++;
      return null;
    }
    this.spent += file.body.length;

    const stem =
      rawName
        .replace(/\.[a-z\d]{1,5}$/i, '')
        .replace(/[^\w.-]+/g, '-')
        .replace(/^[-.]+/, '')
        .slice(0, 60) || 'file';
    const suffix = ext ? `.${ext}` : '';
    let local = `assets/${folder}/${stem}${suffix}`;
    // Compared in lower case because macOS and Windows ignore case.
    if (this.names.has(local.toLowerCase())) local = `assets/${folder}/${stem}-${hash.slice(0, 8)}${suffix}`;
    this.names.add(local.toLowerCase());
    this.byHash.set(`${folder}:${hash}`, local);

    // Written in the background: stylesheets that import each other would
    // otherwise wait on one another forever.
    const { body, url: finalUrl } = file;
    const task = this.write(local, folder === 'css' ? () => this.stylesheet(body.toString('utf8'), finalUrl) : async () => body)
      .catch((e) => void this.errors.push(e))
      .finally(() => this.pending.delete(task));
    this.pending.add(task);
    return local;
  }

  private async stylesheet(text: string, url: string): Promise<string> {
    const css = await this.css(text, url, 'assets/css');
    return this.options.format ? prettify(css, 'css') : css;
  }

  private async write(local: string, content: () => Promise<string | Buffer>): Promise<void> {
    const data = await content();
    const target = path.join(this.root, local);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, data);
    this.stats.saved++;
    this.stats.bytes += Buffer.byteLength(data);
    this.onSaved();
  }

  private async acquire(): Promise<void> {
    if (this.active < this.concurrency) this.active++;
    else await new Promise<void>((r) => this.waiting.push(r)); // the slot is handed over by release()
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }
}
