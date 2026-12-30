import { createHash } from 'node:crypto';
import type { CheerioAPI } from 'cheerio';
import { bareHost, cleanPath } from './url.ts';

/** Parameters that rearrange or narrow a listing instead of naming a page. */
const FILTER =
  /^(sort(_?by)?|order(_?by)?|dir(ection)?|filter.*|f\[.*|(min|max)_?price|price|colou?r|size|brand|rating.*|pa_.*|view|mode|display|layout|per_?page|limit)$/i;
const CALENDAR = /^(date|day|week|month|year|cal.*|tribe.*|eventdisplay|(outlook-)?ical)$/i;
/** Parameters that say which page this is, as in index.php?option=shop&id=5. */
const IDENTITY = /^(.*_?id|p|t|topic|article|option|route|title|cat|category|tag)$/i;
const MAX_FILTERED = 20;
const MAX_DATES = 60;
const MAX_COMBINATIONS = 8;
const MAX_ALIKE = 20;
const MONTHS =
  /\b(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?|(mon|tues?|wed(nes)?|thu(rs)?|fri|sat(ur)?|sun)(day)?)\b/gi;

export interface Trap {
  rule: string;
  count: number;
  example: string;
}

/**
 * Stops the crawl from following links that a site can generate forever: filter
 * combinations, calendars, and folders that repeat because of broken relative links.
 */
export class TrapGuard {
  private enabled: boolean;
  private counts = new Map<string, number>();
  private combinations = new Map<string, Set<string>>();
  private alike = new Map<string, number>();
  private exhausted = new Set<string>();
  private found = new Map<string, Trap>();

  constructor(enabled: boolean) {
    this.enabled = enabled;
  }

  /** Whether to follow a newly found link. Each URL should be offered once. */
  admits(url: URL): boolean {
    if (!this.enabled) return true;
    const rule = this.check(url);
    if (rule) this.report(rule, url);
    return !rule;
  }

  /** Whether a link that was admitted earlier has since turned out to be part of a trap. */
  isExhausted(url: URL): boolean {
    if (!this.enabled || !this.exhausted.has(shapeOf(url))) return false;
    this.report(`Near-identical pages like ${shapeOf(url)}`, url);
    return true;
  }

  /** Learns from a visited page. `signature` is its text without numbers and dates. */
  visited(url: URL, signature: string | null): void {
    if (!signature) return;
    const shape = shapeOf(url);
    if (!shape.includes('#') && !url.search) return; // the addresses do not count upwards
    const key = `${shape} ${signature}`;
    const n = (this.alike.get(key) ?? 0) + 1;
    this.alike.set(key, n);
    if (n >= MAX_ALIKE) this.exhausted.add(shape);
  }

  get traps(): Trap[] {
    return [...this.found.values()].sort((a, b) => b.count - a.count);
  }

  private report(rule: string, url: URL): void {
    const trap = this.found.get(rule) ?? { rule, count: 0, example: url.href };
    trap.count++;
    this.found.set(rule, trap);
  }

  private check(url: URL): string | null {
    const segments = url.pathname.split('/').filter(Boolean);
    const words = segments.filter((s) => !/^\d+$/.test(s));
    if (url.href.length > 2000 || segments.length > 25 || words.some((w) => words.filter((x) => x === w).length > 3)) {
      return 'Folders that repeat or nest without end';
    }
    const shape = shapeOf(url);
    if (this.exhausted.has(shape)) return `Near-identical pages like ${shape}`;

    const names = [...new Set(url.searchParams.keys())].sort();
    if (!names.length) return null;
    const place = bareHost(url.host) + (cleanPath(url) || '/');
    const identity = names
      .filter((n) => IDENTITY.test(n) && !FILTER.test(n))
      .map((n) => `${n}=${url.searchParams.getAll(n)}`)
      .join('&');
    const family = `${place}?${identity}`;
    const others = names.filter((n) => !IDENTITY.test(n) || FILTER.test(n));

    const combinations = this.combinations.get(family) ?? new Set();
    this.combinations.set(family, combinations);
    if (combinations.size < MAX_COMBINATIONS) combinations.add(others.join('&'));
    else if (others.length > 1 && !combinations.has(others.join('&'))) return `Filter combinations on ${place}`;

    if (names.some((n) => FILTER.test(n)) && this.count(`filter ${family}`) > MAX_FILTERED) return `Filters or sorting on ${place}`;
    if (names.some((n) => CALENDAR.test(n)) && this.count(`dates ${family}`) > MAX_DATES) return `Calendar dates on ${place}`;
    return null;
  }

  private count(key: string): number {
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    return n;
  }
}

/** The pattern an address follows: /events/2031-05?view=x is "/events/#-#?view". */
function shapeOf(url: URL): string {
  const names = [...new Set(url.searchParams.keys())].sort().join('&');
  return bareHost(url.host) + (cleanPath(url) || '/').replace(/\d+/g, '#') + (names ? `?${names}` : '');
}

const HIDDEN = new Set(['script', 'style', 'noscript', 'template', 'svg']);
const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32);

/**
 * Identifies what a page shows, ignoring markup, tokens and links. `hash` is equal
 * for two copies of one page; `signature` also for pages that differ only in numbers
 * and dates. Both are null when the page shows too little to compare.
 */
export function contentOf($: CheerioAPI): { hash: string | null; signature: string | null } {
  const words: string[] = [];
  const media: string[] = [];
  const walk = (node: any) => {
    if (node.type === 'text') words.push(node.data);
    else if (node.type === 'tag' && !HIDDEN.has(node.name)) {
      const src = node.attribs?.['data-src'] ?? node.attribs?.src ?? node.attribs?.data;
      if (src) media.push(src);
      for (const child of node.children) walk(child);
    }
  };
  for (const node of $('body').contents().toArray()) walk(node);
  const text = words.join(' ').replace(/\s+/g, ' ').trim();
  if (text.length < 50 && !media.length) return { hash: null, signature: null };
  const all = [$('title').first().text().trim(), text, ...media].join('\n');
  return { hash: digest(all), signature: digest(all.replace(MONTHS, '#').replace(/\d+/g, '#')) };
}
