import { createHash } from 'node:crypto';
import { appendFile, constants, copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AssetKind, Options } from './config.ts';
import { type Fetched, type Fetcher, HttpError } from './fetcher.ts';
import { prettify } from './format.ts';
import { readLines, writeLines } from './store.ts';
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

/** Files that a module names: static and dynamic imports, new URL(…, import.meta.url), and Vite's list of files to preload. */
const MODULE_REFS =
  /(?<![\w$.])(?:import|export)\s*(?:[^"'`;()=]{0,5000}?\bfrom\s*)?(?<q1>["'])(?<fixed>[^"'\n]+)\k<q1>|(?<![\w$.])import\(\s*(?:\/\*[^*]*\*\/\s*)*(?<q2>["'`])(?<lazy>[^"'`$\n]+)\k<q2>|\bnew URL\(\s*(?<q3>["'`])(?<file>[^"'`$\n]+)\k<q3>\s*,\s*import\.meta\.url\s*\)|\b__vite__mapDeps\s*=[^[\]]{0,300}\[(?<list>[^\]]*)\]/g;

export interface AssetStats {
  saved: number;
  bytes: number;
  /** Files left on the live site because of the options. */
  skipped: number;
  failed: { url: string; error: string }[];
}

/** A file kept from an earlier run. Stylesheets and scripts that import others are not kept: the files they point to may be missing. */
interface StoredFile {
  url: string;
  local: string;
  hash: string;
  bytes: number;
}

/** Downloads each asset once and hands back its path, relative to the site root. */
export class AssetStore {
  readonly stats: AssetStats = { saved: 0, bytes: 0, skipped: 0, failed: [] };
  private byUrl = new Map<string, Promise<string | null>>();
  private byHash = new Map<string, string>();
  private names = new Set<string>();
  private pending = new Set<Promise<void>>();
  private errors: unknown[] = [];
  private index?: string;
  private stored = new Map<string, StoredFile>();
  /** Stored files that this run has not used yet, by path. */
  private unused = new Map<string, StoredFile>();
  private writes = new Map<string, Promise<void>>();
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

  /** Records saved files in `index`, and reuses the ones an earlier run recorded there. */
  async resume(index: string): Promise<void> {
    const files = await readLines<StoredFile>(index);
    await writeLines(index, files);
    this.index = index;
    for (const file of files) {
      this.stored.set(file.url, file);
      this.unused.set(file.local, file);
      this.names.add(file.local.toLowerCase());
      this.byHash.set(file.hash, file.local);
    }
  }

  /** Saves further files in `root`, which holds a copy of everything so far. They are not kept for a later run. */
  moveTo(root: string): void {
    this.root = root;
    this.index = undefined;
  }

  /** Saves a file at a given path. Returns false if there is no such file, or the options say to leave it. */
  async place(url: string, target: string): Promise<boolean> {
    const known = await this.byUrl.get(url);
    // The links in a stylesheet or script depend on where it is, so those are saved again.
    if (known && !/\.(css|m?js)$/i.test(known)) {
      const to = path.join(this.root, target);
      await mkdir(path.dirname(to), { recursive: true });
      await copyFile(path.join(this.root, known), to, constants.COPYFILE_FICLONE);
      return true;
    }
    const ext = path.extname(target).slice(1).toLowerCase();
    const folder = FOLDERS.find(([, , e]) => e.test(ext))?.[0] ?? 'other';
    let file: Fetched | null;
    try {
      file = await this.download(url, folder);
      if (file && this.isUnwanted(folder, file.body.length)) {
        this.stats.skipped++;
        file = null;
      }
    } catch (e) {
      // Scripts often ask for files that the live site does not have either.
      if (!(e instanceof HttpError)) this.stats.failed.push({ url, error: (e as Error).message });
      return false;
    }
    if (!file) return false;
    const { body, url: base } = file;
    this.spent += body.length;
    this.names.add(target.toLowerCase());
    const dir = path.posix.dirname(target).replace(/^\.$/, '');
    await this.write(target, async () => {
      if (folder === 'css') return this.stylesheet(body.toString('utf8'), base, dir);
      return folder === 'js' ? this.script(body.toString('utf8'), base, dir) : body;
    });
    await this.drain();
    return true;
  }

  /** Fetches a file, or returns null if the options say to leave files of this kind. */
  private async download(url: string, folder?: string): Promise<Fetched | null> {
    await this.acquire();
    let file: Fetched;
    try {
      // Checked before downloading when the name already gives the kind away.
      if (folder && this.isUnwanted(folder)) {
        this.stats.skipped++;
        return null;
      }
      file = await this.fetcher.get(url, this.options.maxAssetMb * MB);
    } finally {
      this.release();
    }
    if (/^text\/html/i.test(file.contentType)) throw new HttpError('Got an HTML page instead of a file');
    return file;
  }

  /** Paths of files from an earlier run that nothing refers to any more. */
  get leftovers(): string[] {
    return [...this.unused.keys()];
  }

  private reuse(local: string): string {
    const file = this.unused.get(local);
    if (file) {
      this.unused.delete(local);
      this.spent += file.bytes;
      this.stats.saved++;
      this.stats.bytes += file.bytes;
      this.onSaved();
    }
    return local;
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

  /** Saves the files that a module loads by itself, and points the module at them. Names of packages are left alone. */
  async script(text: string, base: string, fromDir = ''): Promise<string> {
    const local = async (ref: string) => {
      const out = await this.localize(ref, base, fromDir);
      return /^([a-z][a-z\d+.-]*:|\.\.?\/)/i.test(out) ? out : `./${out}`;
    };
    const isAddress = (ref: string) => /^(\.{0,2}\/|https?:)/.test(ref) && !ref.endsWith('/');
    const edits: { at: number; length: number; out: Promise<string> }[] = [];
    for (const m of text.matchAll(MODULE_REFS)) {
      const { fixed, lazy, file, list } = m.groups!;
      if (list !== undefined) {
        const start = m.index + m[0].length - 1 - list.length;
        for (const item of list.matchAll(/["'](\.{1,2}\/[^"']+)["']/g)) {
          edits.push({ at: start + item.index + 1, length: item[1]!.length, out: local(item[1]!) });
        }
        continue;
      }
      const ref = (fixed ?? lazy ?? file)!;
      // Only new URL() reads a plain name as a file; an import reads it as a package.
      if (!isAddress(ref) && !(file && /^[\w-][^:]*\.\w+$/.test(file))) continue;
      const at = file ? m[0].indexOf(ref, m[0].indexOf('(')) : m[0].lastIndexOf(ref);
      edits.push({ at: m.index + at, length: ref.length, out: local(ref) });
    }
    let result = '';
    let end = 0;
    for (const { at, length, out } of edits) {
      result += text.slice(end, at) + (await out).replace(/["'`\\\n$]/g, encodeURIComponent);
      end = at + length;
    }
    return result + text.slice(end);
  }

  /** Waits for files that are still being written, including nested stylesheets and scripts. */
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
    const kept = this.stored.get(url);
    if (kept && (!this.unused.has(kept.local) || !this.isUnwanted(kept.local.split('/')[1]!, kept.bytes))) return this.reuse(kept.local);
    let file: Fetched | null;
    try {
      file = await this.download(url, urlFolder);
    } catch (e) {
      this.stats.failed.push({ url, error: (e as Error).message });
      return null;
    }
    if (!file) return null;

    const type = file.contentType.split(';')[0]!.trim().toLowerCase();
    const ext = urlFolder ? urlExt : (EXT_BY_TYPE[type] ?? urlExt);
    const folder = FOLDERS.find(([, t, e]) => (ext ? e.test(ext) : t.test(type)))?.[0] ?? 'other';

    const code = folder === 'js' ? file.body.toString('utf8') : '';
    const hasLinks = folder === 'css' || code.search(MODULE_REFS) >= 0;
    // Relative references depend on where a file came from, so only
    // byte-identical files from the same directory count as duplicates.
    const origin = hasLinks ? new URL('.', file.url).href : '';
    const hash = createHash('sha256').update(origin).update(file.body).digest('hex');
    const id = `${folder}:${hash}`;
    const record = (local: string) =>
      this.index && !hasLinks
        ? appendFile(this.index, `${JSON.stringify({ url, local, hash: id, bytes: file.body.length })}\n`)
        : undefined;
    const duplicate = this.byHash.get(id);
    if (duplicate) {
      this.background(async () => {
        await this.writes.get(duplicate);
        await record(duplicate);
      });
      return this.reuse(duplicate);
    }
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
    this.byHash.set(id, local);

    // Written in the background: files that import each other would
    // otherwise wait on one another forever.
    const { body, url: finalUrl } = file;
    const write = this.background(() =>
      this.write(local, async () => {
        if (folder === 'css') return this.stylesheet(body.toString('utf8'), finalUrl);
        return hasLinks ? this.script(code, finalUrl, 'assets/js') : body;
      }),
    );
    this.writes.set(local, write);
    this.background(async () => {
      await write;
      // Listed only once it is complete, so a killed run never leaves half a file in use.
      if (!this.errors.length) await record(local);
    });
    return local;
  }

  private background(work: () => Promise<void>): Promise<void> {
    const task: Promise<void> = work()
      .catch((e) => void this.errors.push(e))
      .finally(() => this.pending.delete(task));
    this.pending.add(task);
    return task;
  }

  private async stylesheet(text: string, url: string, dir = 'assets/css'): Promise<string> {
    const css = await this.css(text, url, dir);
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
