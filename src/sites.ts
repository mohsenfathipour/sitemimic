import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import type { Manifest } from './engine.ts';

export interface Site {
  name: string;
  dir: string;
  manifest: Manifest;
}

/** Parsed manifests by path: the panel asks often, and they are large when every page is saved. */
const cache = new Map<string, { changed: number; manifest: Manifest }>();

/** Finds a clone by folder name. Only folders holding a mimic.json count. */
export async function getSite(root: string, name: string): Promise<Site | null> {
  if (name.startsWith('.') || path.basename(name) !== name || name.includes('\\')) return null;
  const dir = path.join(root, name);
  try {
    const file = path.join(dir, 'mimic.json');
    const { mtimeMs: changed } = await stat(file);
    const known = cache.get(file);
    const manifest = known?.changed === changed ? known.manifest : (JSON.parse(await readFile(file, 'utf8')) as Manifest);
    cache.set(file, { changed, manifest });
    return Array.isArray(manifest.templates) ? { name, dir, manifest } : null;
  } catch {
    return null;
  }
}

/** All clones, newest first. */
export async function listSites(root: string): Promise<Site[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const sites = await Promise.all(entries.filter((e) => e.isDirectory()).map((e) => getSite(root, e.name)));
  return sites.filter((s) => s !== null).sort((a, b) => b.manifest.createdAt.localeCompare(a.manifest.createdAt));
}

export async function deleteSite(root: string, name: string): Promise<boolean> {
  const site = await getSite(root, name);
  if (site) await rm(site.dir, { recursive: true });
  return site !== null;
}

const COMPRESSIBLE = /\.(html|css|m?js|json|svg|txt|xml)$/i;

/** Streams a clone as a ZIP, one file at a time, leaving out internal files such as thumbnails. */
export async function zipSite(site: Site, output: Writable): Promise<void> {
  const entries = await readdir(site.dir, { withFileTypes: true, recursive: true });
  const files = entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(site.dir, path.join(e.parentPath, e.name)))
    .filter((f) => !f.split(path.sep).some((part) => part.startsWith('.')))
    .sort();

  let failure: Error | null = null;
  output.on('error', (e) => (failure = e));
  output.on('close', () => (failure ??= output.writableFinished ? null : new Error('Download stopped')));
  let ended = false;
  const finished = new Promise<void>((done, fail) => {
    const zip = new Zip((error, chunk, final) => {
      if (error) return fail(error);
      output.write(chunk);
      if (final) {
        ended = true;
        output.end();
        done();
      }
    });
    (async () => {
      try {
        for (const file of files) {
          const name = [site.name, ...file.split(path.sep)].join('/');
          const entry = COMPRESSIBLE.test(file) ? new ZipDeflate(name, { level: 6 }) : new ZipPassThrough(name);
          zip.add(entry);
          for await (const chunk of createReadStream(path.join(site.dir, file))) {
            if (failure) throw failure;
            entry.push(new Uint8Array(chunk));
            if (output.writableNeedDrain) await Promise.race([once(output, 'drain'), once(output, 'close')]);
          }
          entry.push(new Uint8Array(0), true);
        }
        zip.end();
      } catch (e) {
        zip.terminate();
        fail(e as Error);
      }
    })();
  });
  await finished;
  if (!ended) throw new Error('ZIP was not completed');
}
