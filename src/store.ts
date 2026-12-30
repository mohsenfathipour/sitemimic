import { appendFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Options } from './config.ts';
import { siteDir, startUrls } from './url.ts';

/** A visited page. Its HTML is on disk, so that large sites do not fill the memory. */
export interface SavedPage {
  id: number;
  url: string;
  requested: string;
  depth: number;
  rendered: boolean;
  title: string;
  links: string[];
  bytes: number;
  hash: string | null;
  signature: string | null;
}

/** An address that led to a page already saved, by redirect or with the same content. */
export interface SavedAlias {
  alias: string;
  of: string;
  duplicate: boolean;
  signature: string | null;
}

export type Saved = SavedPage | SavedAlias;

export async function readLines<T>(file: string): Promise<T[]> {
  const text = await readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return '';
    throw e;
  });
  return text.split('\n').flatMap((line) => {
    try {
      return line ? [JSON.parse(line) as T] : [];
    } catch {
      return []; // cut off when the run was killed
    }
  });
}

/** Rewrites the file, so that new lines cannot join one that was cut off. */
export const writeLines = (file: string, lines: unknown[]) => writeFile(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));

export class PageStore {
  private dir: string;
  private index: string;
  private next = 1;

  constructor(work: string) {
    this.dir = path.join(work, 'pages');
    this.index = path.join(work, 'pages.jsonl');
  }

  /** Prepares the folder and returns what an earlier run left in it. */
  async open(): Promise<Saved[]> {
    await mkdir(this.dir, { recursive: true });
    const saved = await readLines<Saved>(this.index);
    await writeLines(this.index, saved);
    for (const s of saved) if ('id' in s) this.next = Math.max(this.next, s.id + 1);
    return saved;
  }

  newId(): number {
    return this.next++;
  }

  /** The page is listed only once its HTML is safely on disk. */
  async save(page: SavedPage, html: string): Promise<void> {
    await writeFile(this.file(page.id), html);
    await appendFile(this.index, `${JSON.stringify(page)}\n`);
  }

  async saveAlias(alias: SavedAlias): Promise<void> {
    await appendFile(this.index, `${JSON.stringify(alias)}\n`);
  }

  html(id: number): Promise<string> {
    return readFile(this.file(id), 'utf8');
  }

  private file(id: number): string {
    return path.join(this.dir, `${id}.html`);
  }
}

/** What is known about a run that can be resumed. Never holds access details, only their kinds. */
export interface RunInfo {
  source: string;
  options: Options;
  access: string[];
  startedAt: string;
  /** Missing when the run was killed. */
  stoppedAt?: string;
  pages?: number;
  /** Pages found but not visited. */
  left?: number;
}

export interface Unfinished extends RunInfo {
  name: string;
  pages: number;
}

const PREFIX = '.partial-';
/** The folder name a run gets, from the address as typed. */
export const projectDir = (input: string, name: string) => siteDir(new URL(startUrls(input)[0]!), name);
export const partialDir = (root: string, name: string) => path.join(root, PREFIX + name);

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Whether a run is using the folder now. */
async function isLocked(dir: string): Promise<boolean> {
  const pid = Number(await readFile(path.join(dir, 'lock'), 'utf8').catch(() => ''));
  return pid > 0 && isRunning(pid);
}

export async function lock(dir: string): Promise<void> {
  if (await isLocked(dir)) {
    throw new Error(`Another run is already cloning this site. If that is not so, delete ${path.join(dir, 'lock')}`);
  }
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'lock'), String(process.pid));
}
export const unlock = (dir: string) => rm(path.join(dir, 'lock'), { force: true });

export const writeRun = (dir: string, info: RunInfo) => writeFile(path.join(dir, 'run.json'), `${JSON.stringify(info, null, 2)}\n`);

/** A stopped run of a site, if there is one with at least one page. */
export async function getUnfinished(root: string, name: string): Promise<Unfinished | null> {
  if (!name || /[/\\\0]/.test(name)) return null;
  const dir = partialDir(root, name);
  try {
    const info = JSON.parse(await readFile(path.join(dir, 'run.json'), 'utf8')) as RunInfo;
    if (await isLocked(dir)) return null;
    const pages = info.pages ?? (await readLines<Saved>(path.join(dir, 'pages.jsonl'))).filter((s) => 'id' in s).length;
    return pages ? { ...info, name, pages } : null;
  } catch {
    return null;
  }
}

export async function listUnfinished(root: string): Promise<Unfinished[]> {
  const names = (await readdir(root).catch(() => [])).filter((n) => n.startsWith(PREFIX)).map((n) => n.slice(PREFIX.length));
  return (await Promise.all(names.map((n) => getUnfinished(root, n)))).filter((u) => u !== null);
}

export async function discardUnfinished(root: string, name: string): Promise<boolean> {
  if (!(await getUnfinished(root, name))) return false;
  await rm(partialDir(root, name), { recursive: true, force: true });
  return true;
}
