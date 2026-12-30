const TRACKING_PARAM = /^(utm_.*|gclid|fbclid|msclkid|mc_[ce]id|_ga|_gl|igshid|replytocom)$/i;
const NON_PAGE =
  /\.(jpe?g|png|gif|webp|avif|svg|ico|bmp|css|m?js|json|xml|rss|atom|txt|pdf|zip|gz|tar|rar|7z|dmg|exe|docx?|xlsx?|pptx?|csv|mp[34]|m4[av]|webm|ogg|wav|mov|avi|woff2?|ttf|otf|eot)$/i;
export const IMAGE = /\.(jpe?g|png|gif|webp|avif|svg)$/i;

/** Turns what a person types ("example.com") into URLs to try, in order. */
export function startUrls(input: string): string[] {
  const text = input.trim();
  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(text);
  const local = /^(localhost|127\.|\[::1\])/i.test(text);
  const candidates = hasScheme ? [text] : local ? [`http://${text}`] : [`https://${text}`, `http://${text}`];
  return candidates.map((c) => {
    let url: URL;
    try {
      url = new URL(c);
    } catch {
      throw new Error(`Not a valid URL: ${input}`);
    }
    if (!/^https?:$/.test(url.protocol)) throw new Error('Only http and https URLs are supported');
    if (url.username || url.password) throw new Error('URLs containing credentials are not supported');
    return url.href;
  });
}

export function resolve(href: string | undefined, base: string): URL | null {
  if (!href) return null;
  try {
    const url = new URL(href.trim(), base);
    return /^https?:$/.test(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

/** The URL to request: no fragment and no tracking parameters. */
export function canonical(url: URL): string {
  const u = new URL(url);
  u.hash = '';
  for (const name of [...u.searchParams.keys()]) if (TRACKING_PARAM.test(name)) u.searchParams.delete(name);
  return u.href;
}

/** Path without a trailing slash or index file: /a/index.html and /a/ are both "/a". */
export const cleanPath = (url: URL) => url.pathname.replace(/\/index\.(html?|php)$/i, '').replace(/\/+$/, '');

const bareHost = (host: string) => host.replace(/^www\./, '');

/** Identity of a page: ignores scheme, "www.", trailing slashes and index files. */
export function pageKey(href: string): string {
  const u = new URL(canonical(new URL(href)));
  return bareHost(u.host) + (cleanPath(u) || '/') + u.search;
}

export function sameSite(url: URL, site: URL, subdomains: boolean): boolean {
  const a = bareHost(url.host);
  const b = bareHost(site.host);
  return a === b || (subdomains && a.endsWith(`.${b}`));
}

/**
 * Whether a URL belongs to the clone: on the site and, when the start address was
 * inside a folder (/docs/v2/), in that folder. Subdomains have no such folder.
 */
export function inScope(url: URL, site: URL, options: { subdomains: boolean; wholeSite: boolean }): boolean {
  if (!sameSite(url, site, options.subdomains)) return false;
  if (options.wholeSite || bareHost(url.host) !== bareHost(site.host)) return true;
  const folder = site.pathname.slice(0, site.pathname.lastIndexOf('/') + 1);
  return `${url.pathname}/`.startsWith(folder);
}

export const looksLikePage = (url: URL) => !NON_PAGE.test(url.pathname);

/** Groups URLs that are probably siblings: /blog/a and /blog/b are both "/blog". */
export function sectionOf(href: string): string {
  const u = new URL(href);
  const path = cleanPath(u);
  if (u.search) return `${bareHost(u.host)}${path}?`;
  const parts = path
    .split('/')
    .slice(0, -1)
    .map((p) => (/^\d+$/.test(p) ? '#' : p));
  return bareHost(u.host) + parts.join('/');
}

/** Folder name for a site, safe on every OS. */
export const siteDir = (site: URL) => bareHost(site.host).replace(/[^a-z\d.-]/gi, '_');
