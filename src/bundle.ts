import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { load } from 'cheerio';
import type { Plugin } from 'esbuild';
import { runWorkers } from './pace.ts';
import { relativeLink } from './paths.ts';

const FOLDER = 'assets/js';

/**
 * Runs before the bundled modules. Modules ask for their own address, and a
 * bundler such as Vite adds stylesheets in a mode that browsers block for files on disk.
 * Imports that load later wait for the other scripts of the page, as they did when they came over the network.
 */
const BANNER = `"use strict";
var mimicScriptUrl = document.currentScript.src;
var mimicReady = new Promise((done) => document.addEventListener("DOMContentLoaded", () => done()));
if (location.protocol === "file:") {
  Object.defineProperty(HTMLLinkElement.prototype, "crossOrigin", { configurable: true, get: () => null, set() {} });
}`;

/** Finds modules only inside the clone, never among the packages of the folder it was saved in. */
const insideClone = (root: string): Plugin => ({
  name: 'inside-clone',
  setup(build) {
    build.onResolve({ filter: /.*/ }, ({ path: ref, resolveDir, kind }) => {
      if (kind === 'entry-point') return undefined;
      if (/^(https?:|data:)/.test(ref)) {
        // A dynamic import of a live address still works in an ordinary script. A static one cannot.
        return kind === 'dynamic-import' ? { path: ref, external: true } : { errors: [{ text: `${ref} was not saved` }] };
      }
      const file = path.resolve(resolveDir, decodeURI(ref).replace(/[?#].*$/, ''));
      if (!/^\.\.?\//.test(ref) || !file.startsWith(root + path.sep)) return { errors: [{ text: `${ref} is not a file` }] };
      return { path: file };
    });
    // Vite also lists the scripts to preload. They are in the bundle now, so an empty one takes their place in the list.
    build.onLoad({ filter: /\.m?js$/ }, async ({ path: file }) => {
      const code = await readFile(file, 'utf8');
      const contents = code.replace(/(\b__vite__mapDeps\s*=[^[\]]{0,300}\[)([^\]]*)\]/g, (_, start: string, list: string) => {
        return `${start}${list.replace(/(["'])\.{1,2}\/[^"']+\.m?js\1/g, '"data:text/javascript,"')}]`;
      });
      return { contents, loader: 'js' };
    });
  },
});

interface Edit {
  start: number;
  end: number;
  text: string;
}

/**
 * Browsers refuse to load module scripts from a file on disk. This joins the
 * modules of each page into one ordinary script, so a page also works when it is
 * opened straight from its folder. Modules that cannot be joined stay as they are.
 * Returns the number of pages that still need a web server.
 */
export async function bundleModules(root: string, files: string[], concurrency: number, signal: AbortSignal): Promise<number> {
  const { build } = await import('esbuild');
  const base = path.resolve(root);
  const bundles = new Map<string, Promise<string | null>>();
  let unchanged = 0;

  /** Pages that use the same modules in the same order share one file. */
  const bundle = (code: string, dir: string, name: string): Promise<string | null> => {
    const key = `${dir}\0${code}`;
    let made = bundles.get(key);
    if (!made) {
      const make = async () => {
        const result = await build({
          stdin: { contents: code, resolveDir: dir, loader: 'js' },
          absWorkingDir: base,
          bundle: true,
          write: false,
          format: 'iife',
          platform: 'browser',
          target: 'esnext',
          charset: 'utf8',
          minifyWhitespace: true,
          // Settings and hints of the folder around the clone do not apply to it.
          ignoreAnnotations: true,
          tsconfigRaw: '{}',
          define: { 'import.meta.url': 'mimicScriptUrl' },
          banner: { js: BANNER },
          logLevel: 'silent',
          plugins: [insideClone(base)],
        }).catch(() => null);
        if (!result) return null;
        // How esbuild writes a dynamic import of a module in the bundle.
        const contents = result.outputFiles[0]!.text.replace(/\bPromise\.resolve\(\)(?=\.then\(\(\)=>\(?(init_|__toESM\())/g, 'mimicReady');
        const file = `${FOLDER}/${name}.bundle-${createHash('sha256').update(contents).digest('hex').slice(0, 8)}.js`;
        await writeFile(path.join(base, file), contents);
        return file;
      };
      bundles.set(key, (made = make()));
    }
    return made;
  };

  const convert = async (file: string) => {
    const target = path.join(base, file);
    const html = await readFile(target, 'utf8');
    if (!/type\s*=\s*["']?module/i.test(html)) return;
    const $ = load(html, { sourceCodeLocationInfo: true });
    const dir = path.dirname(target);
    const modules = $('script[type="module" i]')
      .toArray()
      // Inline modules that load nothing already work from disk.
      .filter((el) => $(el).attr('src') || /\bimport\b/.test($(el).text()));
    if (!modules.length) return;

    // Imports are written from the script folder, so that pages in different folders can share a bundle.
    const scripts = path.join(base, FOLDER);
    let isShared = true;
    let name = 'page';
    const imports: string[] = [];
    for (const el of modules) {
      const src = $(el).attr('src');
      if (!src) {
        isShared = false;
        continue;
      }
      const script = /^[a-z][a-z\d+.-]*:|^\/\//i.test(src) ? null : path.resolve(dir, decodeURI(src).replace(/[?#].*$/, ''));
      if (!script?.startsWith(base + path.sep)) return void unchanged++;
      const from = path.relative(scripts, script).split(path.sep).join('/');
      imports.push(`import ${JSON.stringify(from.startsWith('.') ? from : `./${from}`)};`);
      name = path.basename(script).replace(/\.m?js$/, '');
    }
    // Code written in the page is joined only when it is the page's one module; its names must not mix with others.
    if (!isShared && modules.length > 1) return void unchanged++;
    const made = await (isShared ? bundle(imports.join('\n'), scripts, name) : bundle($(modules[0]!).text(), dir, name));
    if (!made) return void unchanged++;

    // Edited in place, which leaves the rest of the page exactly as it was. The
    // bundle takes the place of the last module: it needs the scripts before that one.
    const last = modules.at(-1)!;
    const edits: Edit[] = modules.map((el) => {
      const { startOffset: start, endOffset: end } = el.sourceCodeLocation!;
      if (el !== last) return { start, end, text: '' };
      $(el).removeAttr('type').removeAttr('async').text('');
      $(el)
        .attr('defer', '')
        .attr('src', relativeLink(path.posix.dirname(file).replace(/^\.$/, ''), made));
      return { start, end, text: $.html(el) };
    });
    let result = '';
    let at = 0;
    for (const { start, end, text } of edits) {
      result += html.slice(at, start) + text;
      // Leaves no empty line behind.
      at = text ? end : end + (/^[ \t]*\r?\n[ \t]*/.exec(html.slice(end))?.[0].length ?? 0);
    }
    await writeFile(target, result + html.slice(at));
  };

  const queue = files.values();
  await runWorkers(concurrency, async (isOver) => {
    for (const file of queue) {
      if (isOver()) return;
      signal.throwIfAborted();
      await convert(file);
    }
  });
  return unchanged;
}
