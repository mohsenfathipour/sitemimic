import { createHash } from 'node:crypto';
import path from 'node:path';
import { bareHost, pageKey } from './url.ts';

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;
const short = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 8);

/** Makes one part of an address safe as a file name on every OS. */
function safeName(text: string): string {
  let name = text;
  try {
    name = decodeURIComponent(text);
  } catch {}
  name = name
    .normalize('NFC')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are not allowed in file names
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '-')
    .replace(/^\.+/, '_')
    .replace(/[. ]+$/, '');
  if (RESERVED.test(name)) name = `_${name}`;
  return [...name].length > 60 ? `${[...name].slice(0, 50).join('')}-${short(text)}` : name || '_';
}

/** Gives each page a file at its original path: /blog/a becomes blog/a/index.html. */
export class PageFiles {
  private site: URL;
  private used = new Set<string>();

  constructor(site: URL) {
    this.site = site;
  }

  add(href: string): string {
    const url = new URL(href);
    const parts = url.pathname.split('/').filter(Boolean).map(safeName);
    const last = parts.at(-1) ?? '';
    let stem = 'index';
    if (/\.html?$/i.test(last) && !url.pathname.endsWith('/')) stem = parts.pop()!.replace(/\.html?$/i, '');
    else if (/^index\.\w+$/i.test(last)) parts.pop();
    // A folder may not share its name with a page such as a.html.
    const folders = parts.map((p) => (/\.html?$/i.test(p) ? `${p}_` : p));
    if (bareHost(url.host) !== bareHost(this.site.host)) folders.unshift(safeName(bareHost(url.host)));
    if (url.search) stem += `-${safeName(url.search.slice(1).replace(/[=&+%]+/g, '-'))}`;
    let file = [...folders, `${stem}.html`].join('/');
    // Compared in lower case because macOS and Windows ignore case.
    if (this.used.has(file.toLowerCase())) file = [...folders, `${stem}-${short(pageKey(href))}.html`].join('/');
    this.used.add(file.toLowerCase());
    return file;
  }
}

/** The address of one local file as written in another that sits in `fromDir`. */
export const relativeLink = (fromDir: string, file: string) =>
  path.posix.relative(fromDir, file).split('/').map(encodeURIComponent).join('/');
