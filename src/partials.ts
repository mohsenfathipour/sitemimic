import { type CheerioAPI, load } from 'cheerio';

const PARTS = [
  { name: 'header', selector: 'header, [role="banner"], #header, .site-header' },
  { name: 'footer', selector: 'footer, [role="contentinfo"], #footer, .site-footer' },
] as const;
const STATE = /^(active|current.*|selected|is-active|is-current)$/i;

export interface Partial {
  file: string;
  templates: string[];
}

function findPart($: CheerioAPI, { name, selector }: (typeof PARTS)[number]) {
  const found = $(selector).filter((_, el) => $(el).parents('main, article, section, aside').length === 0);
  return name === 'header' ? found.first() : found.last();
}

/** Compares parts while ignoring whitespace and which menu item is highlighted. */
function signature(html: string): string {
  const $ = load(html, null, false);
  $('[aria-current]').removeAttr('aria-current');
  $('[class]').each((_, el) => {
    const classes = $(el)
      .attr('class')!
      .split(/\s+/)
      .filter((c) => c && !STATE.test(c));
    if (classes.length) $(el).attr('class', classes.join(' '));
    else $(el).removeAttr('class');
  });
  return $.html().replace(/\s+/g, ' ');
}

/**
 * Finds the header and footer that templates share. Templates stay complete, with
 * the shared part marked by comments, and a copy goes into partials/.
 */
export function extractPartials(templates: Map<string, string>): { files: Map<string, string>; partials: Partial[] } {
  const files = new Map<string, string>();
  const partials: Partial[] = [];
  const documents = [...templates].map(([file, html]) => ({ file, $: load(html) }));
  for (const part of PARTS) {
    const groups = new Map<string, typeof documents>();
    for (const doc of documents) {
      const node = findPart(doc.$, part);
      if (!node.length) continue;
      const key = signature(doc.$.html(node));
      groups.set(key, [...(groups.get(key) ?? []), doc]);
    }
    const shared = [...groups.values()].sort((a, b) => b.length - a.length)[0];
    if (!shared || shared.length < 2) continue;
    const file = `partials/${part.name}.html`;
    files.set(file, shared[0]!.$.html(findPart(shared[0]!.$, part)));
    partials.push({ file, templates: shared.map((d) => d.file) });
    for (const { $ } of shared) findPart($, part).before(`<!-- shared: ${file} -->`).after(`<!-- end shared: ${file} -->`);
  }
  for (const { file, $ } of documents) templates.set(file, $.html());
  return { files, partials };
}
