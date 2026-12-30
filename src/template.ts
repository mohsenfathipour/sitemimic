import { type CheerioAPI, load } from 'cheerio';
import type { AssetStore } from './assets.ts';
import type { Options } from './config.ts';
import { relativeLink } from './paths.ts';
import { IMAGE, resolve } from './url.ts';

const TRACKER_HOST =
  /(^|\.)(googletagmanager\.com|google-analytics\.com|googleadservices\.com|googlesyndication\.com|doubleclick\.net|connect\.facebook\.net|hotjar\.com|clarity\.ms|segment\.(com|io)|mixpanel\.com|amplitude\.com|heapanalytics\.com|fullstory\.com|mouseflow\.com|crazyegg\.com|hs-scripts\.com|hs-analytics\.net|hsadspixel\.net|snap\.licdn\.com|px\.ads\.linkedin\.com|analytics\.tiktok\.com|static\.ads-twitter\.com|bat\.bing\.com|mc\.yandex\.ru|plausible\.io|matomo\.cloud|stats\.wp\.com|pixel\.wp\.com|cloudflareinsights\.com|nr-data\.net|cookielaw\.org|cookiebot\.com|intercom\.io|intercomcdn\.com|criteo\.(com|net)|quantserve\.com|scorecardresearch\.com)$/i;
const TRACKER_CODE =
  /googletagmanager\.com|google-analytics\.com|connect\.facebook\.net|static\.hotjar\.com|clarity\.ms|\bgtag\s*\(|\bfbq\s*\(|\b_gaq\b|\b_paq\b|\bdataLayer\s*=|\bttq\.|snap\.licdn\.com/;
const FRAMEWORK_STATE = 'script#__NEXT_DATA__, script#__NUXT_DATA__, script[src*="/_next/"], script[src*="/_nuxt/"]';

const isTracker = (ref: string | undefined, base: string) => {
  const url = resolve(ref, base);
  return !!url && (TRACKER_HOST.test(url.hostname) || (/(^|\.)facebook\.com$/.test(url.hostname) && url.pathname === '/tr'));
};

function clean($: CheerioAPI, base: string, options: Options, rendered: boolean): void {
  if (options.stripTrackers) {
    $('script[src], iframe[src], img[src]').each((_, el) => {
      if (isTracker($(el).attr('src'), base)) $(el).remove();
    });
    $('script:not([src])').each((_, el) => {
      const code = $(el).text();
      if (!/json/i.test($(el).attr('type') ?? '') && code.length < 5000 && TRACKER_CODE.test(code)) $(el).remove();
    });
    $('noscript').each((_, el) => {
      const inner = load($(el).html() ?? '');
      if (
        inner('iframe, img')
          .toArray()
          .some((x) => isTracker(inner(x).attr('src'), base))
      )
        $(el).remove();
    });
    $('[onclick]').each((_, el) => {
      if (TRACKER_CODE.test($(el).attr('onclick')!)) $(el).removeAttr('onclick');
    });
  }

  // A page that was rendered in a browser, or hydrated by a framework, would try
  // to boot its app again, fail without its backend, and can blank the page.
  const strip = options.scripts === 'strip' || (options.scripts === 'auto' && (rendered || $(FRAMEWORK_STATE).length > 0));
  if (strip) {
    $('script:not([type="application/ld+json"])').remove();
    $('link[as="script"]').remove();
    $('noscript').remove();
    $('img, source, iframe').each((_, el) => {
      const src = $(el).attr('data-src') ?? $(el).attr('data-lazy-src') ?? $(el).attr('data-original');
      const srcset = $(el).attr('data-srcset') ?? $(el).attr('data-lazy-srcset');
      if (src) $(el).attr('src', src);
      if (srcset) $(el).attr('srcset', srcset);
    });
  }

  $('meta[http-equiv="Content-Security-Policy" i], meta[http-equiv="Content-Type" i], meta[charset], meta[name="generator"]').remove();
  $('head').prepend('<meta charset="utf-8">');
  $('link').each((_, el) => {
    const rel = ($(el).attr('rel') ?? '').toLowerCase();
    const isStyle = /\bstylesheet\b/.test(rel);
    // <link rel=preload as=style onload="this.rel='stylesheet'"> is a stylesheet in disguise.
    if (!isStyle && /\bpreload\b/.test(rel) && $(el).attr('as') === 'style' && $(el).attr('onload')) {
      $(el).attr('rel', 'stylesheet').removeAttr('as').removeAttr('onload');
    } else if (!isStyle && !/icon/.test(rel)) $(el).remove();
  });
  // Conditional comments only ever meant something to Internet Explorer.
  $.root()
    .find('*')
    .addBack()
    .contents()
    .each((_, node) => {
      if (node.type === 'comment' && /^\s*(\[if\s|<!\s*\[endif\])/i.test(node.data)) $(node).remove();
    });
  $('[integrity], [crossorigin], [nonce]').removeAttr('integrity').removeAttr('crossorigin').removeAttr('nonce');
}

export interface Links {
  /** The local file, with any fragment, for a link inside the clone; "#" if that page was not saved; null if it leads elsewhere. */
  page(url: URL): string | null;
  /** Whether a link leads to a file of the site, such as a PDF, that should be saved. */
  isFile(url: URL): boolean;
}

export interface TemplateInput {
  html: string;
  url: string;
  rendered: boolean;
}

/** Produces the final HTML of one file, which will sit in `dir`: cleaned, with local assets and links. */
export async function buildTemplate(page: TemplateInput, options: Options, assets: AssetStore, links: Links, dir = ''): Promise<string> {
  const $ = load(page.html);
  const base = resolve($('base[href]').attr('href'), page.url)?.href ?? page.url;
  $('base').remove();
  clean($, base, options, page.rendered);

  const jobs: Promise<unknown>[] = [];
  const localizeAttr = (selector: string, attr: string) =>
    $(selector).each((_, el) => {
      const value = $(el).attr(attr);
      if (value?.trim()) jobs.push(assets.localize(value, base, dir).then((v) => $(el).attr(attr, v)));
    });

  localizeAttr('link[href]', 'href');
  localizeAttr('script[src], img[src], source[src], video[src], audio[src], track[src], embed[src], input[type="image"][src]', 'src');
  localizeAttr('video[poster]', 'poster');
  localizeAttr('object[data]', 'data');
  localizeAttr('body[background], table[background], td[background]', 'background');
  localizeAttr('use[href], image[href]', 'href');
  localizeAttr('use[xlink\\:href], image[xlink\\:href]', 'xlink:href');
  for (const attr of ['data-src', 'data-lazy-src', 'data-original', 'data-bg']) {
    localizeAttr(`[${attr}]:not(iframe)`, attr);
  }
  for (const attr of ['srcset', 'imagesrcset', 'data-srcset', 'data-lazy-srcset']) {
    $(`[${attr}]`).each((_, el) => {
      jobs.push(rewriteSrcset($(el).attr(attr)!, (u) => assets.localize(u, base, dir)).then((v) => $(el).attr(attr, v)));
    });
  }
  $('style').each((_, el) => {
    jobs.push(assets.css($(el).text(), base, dir).then((v) => $(el).text(v)));
  });
  $('script[type="module"]:not([src])').each((_, el) => {
    jobs.push(assets.script($(el).text(), base, dir).then((v) => $(el).text(v)));
  });
  $('[style*="url("]').each((_, el) => {
    jobs.push(assets.css($(el).attr('style')!, base, dir).then((v) => $(el).attr('style', v)));
  });
  const pageLink = (url: URL) => {
    const local = links.page(url);
    if (local === null || local === '#') return local;
    const [file, ...fragment] = local.split('#');
    return [relativeLink(dir, file!), ...fragment].join('#');
  };
  $('iframe[src], frame[src]').each((_, el) => {
    const url = resolve($(el).attr('src'), base);
    if (!url) return;
    const local = pageLink(url);
    $(el).attr('src', local && local !== '#' ? local : url.href);
  });
  $('meta[http-equiv="refresh" i]').each((_, el) => {
    const [, wait, target] = /^\s*([\d.]+)\s*[;,]\s*url\s*=\s*['"]?([^'"]+)/i.exec($(el).attr('content') ?? '') ?? [];
    const url = resolve(target, base);
    if (!url) return;
    const local = pageLink(url);
    if (local === '#') $(el).remove();
    else $(el).attr('content', `${wait}; url=${local ?? url.href}`);
  });

  $('a[href], area[href]').each((_, el) => {
    const href = $(el).attr('href')!;
    if (href.trim().startsWith('#')) return;
    const url = resolve(href, base);
    if (!url) return; // mailto:, tel:, javascript:
    const local = pageLink(url);
    if (local !== null) {
      if (local === '#') $(el).attr('data-mimic-href', url.href);
      $(el).attr('href', local);
    } else if (links.isFile(url) || (IMAGE.test(url.pathname) && $(el).find('img').length)) {
      jobs.push(assets.localize(url.href, base, dir).then((v) => $(el).attr('href', v))); // a download or a lightbox
    } else {
      $(el).attr('href', url.href);
    }
  });

  // A copy must never submit to the live site.
  $('form').each((_, el) => {
    const action = resolve($(el).attr('action') || page.url, base);
    if (action) $(el).attr('data-mimic-action', action.href);
    $(el).attr('action', '#');
  });
  $('[formaction]').removeAttr('formaction');

  await Promise.all(jobs);
  return $.html();
}

export async function rewriteSrcset(value: string, rewrite: (url: string) => Promise<string>): Promise<string> {
  // URLs may contain commas, so candidates cannot simply be split on ",".
  const candidates = [...value.matchAll(/([^\s,]\S*[^\s,]|[^\s,])(?:\s+([\d.]+[wxh]))?\s*(?:,|$)/g)];
  const parts = await Promise.all(candidates.map(async ([, url, size]) => (await rewrite(url!)) + (size ? ` ${size}` : '')));
  return parts.join(', ');
}
