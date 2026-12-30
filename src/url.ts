const TRACKING_PARAM = /^(utm_.*|gclid|fbclid|msclkid|mc_[ce]id|_ga|_gl|igshid|replytocom)$/i;
/** Identifies the visitor, not the page. */
const SESSION_PARAM = /^(phpsessid|jsessionid|aspsessionid.*|session_?id|cfid|cftoken)$/i;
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
    if (url.username || url.password)
      throw new Error('Leave the username and password out of the address and use the login setting (--login)');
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

/** The URL to request: no fragment, and no tracking, session or repeated parameters. */
export function canonical(url: URL): string {
  const u = new URL(url);
  u.hash = '';
  if (/;jsessionid=/i.test(u.pathname)) u.pathname = u.pathname.replace(/;jsessionid=[^/;]*/gi, '');
  // Left as written unless something has to go, since some servers are picky about encoding.
  const pairs = [...u.searchParams];
  const kept = pairs.filter(
    ([name, value], i) =>
      !TRACKING_PARAM.test(name) && !SESSION_PARAM.test(name) && pairs.findIndex(([n, v]) => n === name && v === value) === i,
  );
  if (kept.length < pairs.length || u.href.endsWith('?')) u.search = new URLSearchParams(kept).toString();
  return u.href;
}

/** Path without a trailing slash or index file: /a/index.html and /a/ are both "/a". */
export const cleanPath = (url: URL) => url.pathname.replace(/\/index\.(html?|php)$/i, '').replace(/\/+$/, '');

export const bareHost = (host: string) => host.replace(/^www\./, '');

/** Identity of a page: ignores scheme, "www.", trailing slashes, index files and the order of parameters. */
export function pageKey(href: string): string {
  const u = new URL(canonical(new URL(href)));
  u.searchParams.sort();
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

/** Patterns starting with "/" match the path; others match from the host on. */
export function checkPattern(pattern: string): void {
  const text = pattern.trim().replace(/^https?:\/\//i, '');
  if (!/^[/*]/.test(text) && !/^[^/]*[.:]/.test(text) && !/^localhost(\/|$)/i.test(text)) {
    throw new Error(`Pattern "${pattern}" should start with "/", for example "/${text}"`);
  }
}

function toRegExp(pattern: string): RegExp {
  const text = pattern
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\*+/g, '*');
  return new RegExp(`^${text.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`, 'i');
}

/** Builds a test for the include and exclude patterns, in which "*" stands for anything. */
export function pageFilter({ include, exclude }: { include: string[]; exclude: string[] }): (url: URL) => boolean {
  const matcher = (patterns: string[]) => {
    const rules = patterns.map((p) => ({ fromPath: p.trim().startsWith('/'), test: toRegExp(p) }));
    return (url: URL) => {
      // The added slash lets "/forum/*" cover "/forum" itself.
      const paths = [url.pathname + url.search, ...(url.search ? [] : [`${url.pathname}/`])];
      return rules.some(({ fromPath, test }) => paths.some((p) => test.test(fromPath ? p : bareHost(url.host) + p)));
    };
  };
  const included = matcher(include);
  const excluded = matcher(exclude);
  return (url) => !excluded(url) && (!include.length || included(url));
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

/** Folder name for a project, safe on every OS. Without a name of its own, a project is called after the site. */
export function siteDir(site: URL, name = ''): string {
  if (!name) return bareHost(site.host).replace(/[^a-z\d.-]/gi, '_');
  return [
    ...name
      .normalize('NFC')
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-'),
  ]
    .slice(0, 60)
    .join('')
    .replace(/^[-.]+|[-.]+$/g, '');
}
