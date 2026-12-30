import type { CheerioAPI } from 'cheerio';
import { cleanPath, sectionOf } from './url.ts';

/** Structural features of a page, each with a weight. */
export type Fingerprint = Map<string, number>;

const SKIP = new Set(['script', 'style', 'noscript', 'template', 'link', 'meta', 'br']);
const STATE_CLASS =
  /^(active|current.*|open|closed|selected|hidden|visible|show|js|no-js|lazy.*|loaded|(is|has)-.*|category-.*|tag-.*|.*\d{2,}.*)$/i;
const CHROME = /^(site-|page-|main-|global-)?(header|footer|nav|navbar|navigation|menu)$/i;

/**
 * Describes a page by the set of element/class combinations it uses. Counts are
 * ignored, so a list of 3 cards matches a list of 30. Shared header, nav and
 * footer are left out: they would make every page look alike.
 */
export function fingerprint($: CheerioAPI): Fingerprint {
  const features: Fingerprint = new Map();
  const classes = (el: any): string[] => (el.attribs?.class ?? '').split(/\s+/).filter((c: string) => c && !STATE_CLASS.test(c));

  const walk = (el: any, parent: string, grand: string, inContent: boolean) => {
    const tag: string = el.name;
    if (SKIP.has(tag)) return;
    const own = classes(el);
    const chrome =
      ['header', 'footer', 'nav'].includes(tag) ||
      CHROME.test(el.attribs?.id ?? '') ||
      own.some((c) => CHROME.test(c)) ||
      /^(banner|navigation|contentinfo)$/.test(el.attribs?.role ?? '');
    if (chrome && !inContent) return;

    for (const c of own) features.set(`${tag}.${c}`, 1);
    // Unclassed tags are mostly body copy, so they count for little.
    if (!own.length) features.set(`${grand}>${parent}>${tag}`, 0.25);
    if (tag === 'svg') return;
    const content = inContent || tag === 'main' || tag === 'article';
    for (const child of el.children) if (child.type === 'tag') walk(child, tag, parent, content);
  };

  const body: any = $('body').get(0);
  if (!body) return features;
  for (const c of classes(body)) features.set(`body.${c}`, 1);
  for (const child of body.children) if (child.type === 'tag') walk(child, 'body', '', false);
  return features;
}

/** Weighted Jaccard similarity, 0..1. */
export function similarity(a: Fingerprint, b: Fingerprint): number {
  let shared = 0;
  let total = 0;
  for (const [f, w] of a) {
    total += w;
    if (b.has(f)) shared += w;
  }
  for (const [f, w] of b) if (!a.has(f)) total += w;
  return total === 0 ? 1 : shared / total;
}

export interface Layout<T> {
  representative: T;
  members: T[];
}

/** Groups pages by layout. The first page is the home page and always stands alone. */
export function groupLayouts<T extends { url: string; fingerprint: Fingerprint }>(pages: T[], threshold: number): Layout<T>[] {
  const [home, ...rest] = pages;
  if (!home) return [];
  const groups: T[][] = [];
  for (const page of rest) {
    let best: T[] | undefined;
    let bestScore = threshold;
    for (const group of groups) {
      const score = averageSimilarity(page, group);
      if (score >= bestScore) {
        best = group;
        bestScore = score;
      }
    }
    if (best) best.push(page);
    else groups.push([page]);
  }
  adoptStrays(groups, threshold - 0.15);
  return [{ representative: home, members: [home] }, ...groups.map((members) => ({ representative: mostTypical(members), members }))];
}

/**
 * A lone page that sits beside a group in the URL tree (/shop/x next to /shop/y) is
 * probably the same layout with a block missing, so it needs less similarity to join.
 */
function adoptStrays<T extends { url: string; fingerprint: Fingerprint }>(groups: T[][], threshold: number): void {
  for (const stray of groups.filter((g) => g.length === 1)) {
    const page = stray[0]!;
    const section = sectionOf(page.url);
    if (!section.includes('/')) continue; // top-level pages are not siblings in any useful sense
    const match = groups
      .filter((g) => g !== stray && g.length > 1 && g.some((m) => sectionOf(m.url) === section))
      .map((group) => ({ group, score: averageSimilarity(page, group) }))
      .sort((a, b) => b.score - a.score)[0];
    if (match && match.score >= threshold) {
      match.group.push(page);
      groups.splice(groups.indexOf(stray), 1);
    }
  }
}

// Large groups are sampled so grouping stays fast on big crawls.
const SAMPLE = 12;

function averageSimilarity<T extends { fingerprint: Fingerprint }>(page: T, group: T[]): number {
  const sample = group.slice(0, SAMPLE);
  return sample.reduce((sum, m) => sum + similarity(page.fingerprint, m.fingerprint), 0) / sample.length;
}

function mostTypical<T extends { fingerprint: Fingerprint }>(members: T[]): T {
  let best = members[0]!;
  let bestScore = -1;
  for (const m of members) {
    const score = averageSimilarity(m, members);
    if (score > bestScore) {
      best = m;
      bestScore = score;
    }
  }
  return best;
}

const ARTICLES = /^(blog|news|posts?|articles?|stories|insights|journal|press)$/i;
const slug = (s: string) => {
  let text = s;
  try {
    text = decodeURIComponent(s);
  } catch {}
  return text
    .toLowerCase()
    .replace(/\.[a-z]+$/, '')
    .replace(/[^a-z\d]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
};
const segments = (href: string) => cleanPath(new URL(href)).split('/').filter(Boolean);
/** The last segment that says something: "page" for /blog/page/2. */
const lastWord = (path: string[]) => path.findLast((s) => !/^\d+$/.test(s)) ?? '';

type Named = { url: string; kind: PageKind };
export type PageKind = 'article' | 'product' | 'other';

/** What the page says it is, from Open Graph or schema.org data. */
export function pageKind($: CheerioAPI): PageKind {
  const og = $('meta[property="og:type"]').attr('content') ?? '';
  const data = $('script[type="application/ld+json"]').text();
  if (/product/i.test(og) || $('[itemtype$="schema.org/Product"]').length === 1 || /"@type"\s*:\s*"Product"/.test(data)) return 'product';
  if (/^article$/i.test(og) || /"@type"\s*:\s*"(BlogPosting|NewsArticle|Article)"/.test(data)) return 'article';
  return 'other';
}

/**
 * Picks file names such as home, blog-list, blog-post, page. `known` holds every URL
 * seen on the site, visited or not, which shows whether a page has siblings.
 */
export function nameLayouts(layouts: Layout<Named>[], known: string[] = []): string[] {
  const all = [...layouts.flatMap((l) => l.members.map((m) => m.url)), ...known].map(segments);
  // A folder whose pages use several layouts: there, "shop-detail" would not say which one.
  const isMixed = (url: string) => layouts.filter((l, i) => i > 0 && l.members.some((m) => sectionOf(m.url) === sectionOf(url))).length > 1;
  const used = new Set<string>();
  return layouts.map(({ members, representative }, i) => {
    const name = i === 0 ? 'home' : baseName(members, representative, all, isMixed(representative.url));
    let unique = name;
    for (let n = 2; used.has(unique); n++) unique = `${name}-${n}`;
    used.add(unique);
    return unique;
  });
}

function baseName(members: Named[], representative: Named, all: string[][], mixed: boolean): string {
  const paths = members.map((m) => segments(m.url));
  const isListing = (p: string[]) => p.length > 0 && all.some((o) => o.length > p.length && p.every((s, i) => o[i] === s));

  const mostly = (kind: PageKind) => members.filter((m) => m.kind === kind).length > members.length / 2;

  if (mostly('product')) return 'product';
  if (members.length > 1) {
    // Named after the deepest folder that every member sits in.
    const parents = paths.map((p) => p.slice(0, -1));
    const shared = parents[0]!.filter((_, i) =>
      parents.every((p) => p.slice(0, i + 1).join('/') === parents[0]!.slice(0, i + 1).join('/')),
    );
    const section = slug(lastWord(shared));
    if (section) return `${section}-${shared.some((s) => ARTICLES.test(s)) ? 'post' : 'detail'}`;
    if (mostly('article')) return 'post';
    if (paths.every(isListing)) return 'list';
    return 'page';
  }
  const own = segments(representative.url);
  const name = slug(lastWord(own)) || 'page';
  if (/^\d+$/.test(own.at(-1) ?? '') && own.at(-2) === 'page') return own.length > 2 ? `${slug(lastWord(own.slice(0, -2)))}-page` : 'page';
  const parent = own.slice(0, -1);
  const siblings = new Set(all.filter((o) => o.length === own.length && parent.every((s, i) => o[i] === s)).map((o) => o.at(-1)));
  const section = slug(lastWord(parent));
  if (section && !mixed && siblings.size > 2 && !isListing(own))
    return `${section}-${parent.some((s) => ARTICLES.test(s)) ? 'post' : 'detail'}`;
  return isListing(own) ? `${name}-list` : name;
}
