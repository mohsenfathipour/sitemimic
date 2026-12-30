import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { checkPattern, siteDir } from './url.ts';

export type AssetKind = 'images' | 'fonts' | 'media' | 'other';
const ASSET_KINDS = ['images', 'fonts', 'media', 'other'];

export interface Options {
  /** Project name, which also names the folder. Empty uses the site's address. */
  name: string;
  /** One clean file per layout, or one file per page at its original path. */
  save: 'templates' | 'pages';
  render: 'auto' | 'browser' | 'http';
  scripts: 'auto' | 'keep' | 'strip';
  /** 0 means no limit, which also lifts maxDepth. */
  maxPages: number;
  /** Stop visiting pages after this long, then build what was found. 0 means no limit. */
  maxMinutes: number;
  maxDepth: number;
  concurrency: number;
  /** Minimum gap between page requests, in ms. */
  delay: number;
  /** Per-request timeout, in ms. */
  timeout: number;
  /** Extra attempts when the server is busy or the connection drops. */
  retries: number;
  /** Download speed limit in KB per second. 0 means no limit. */
  bandwidth: number;
  /** Accept-Language header, such as "fr-FR,fr;q=0.9". Empty sends none. */
  language: string;
  /** HTTP proxy address, without a login. Empty means none. */
  proxy: string;
  maxAssetMb: number;
  /** Once this much is saved, only CSS and scripts are still downloaded. 0 means no limit. */
  maxTotalMb: number;
  /** Kinds of files to leave on the live site. */
  skipTypes: AssetKind[];
  /** When not empty, only pages matching one of these patterns are visited. */
  include: string[];
  /** Pages matching one of these patterns are never visited. Wins over include. */
  exclude: string[];
  /** Extra pages to visit, even outside the starting folder or the patterns. */
  alsoVisit: string[];
  /** 0..1: how alike two pages must be to share a template. */
  similarity: number;
  subdomains: boolean;
  /** Visit the whole site even when the start address is inside a folder. */
  wholeSite: boolean;
  respectRobots: boolean;
  /** Stop following links that a site can generate forever, such as calendars. */
  trapGuard: boolean;
  stripTrackers: boolean;
  /** Pretty-print HTML and CSS. */
  format: boolean;
  /** Open the finished pages in a browser and save the files their scripts ask for. */
  runScripts: boolean;
  /** Take a screenshot of each template for the panel. */
  thumbnails: boolean;
  userAgent: string;
  out: string;
}

export const VERSION: string = createRequire(import.meta.url)('../package.json').version;

export const DEFAULTS: Options = {
  name: '',
  save: 'templates',
  render: 'auto',
  scripts: 'auto',
  maxPages: 0,
  maxMinutes: 0,
  maxDepth: 5,
  concurrency: 4,
  delay: 200,
  timeout: 30_000,
  retries: 2,
  bandwidth: 0,
  language: '',
  proxy: '',
  maxAssetMb: 25,
  maxTotalMb: 0,
  skipTypes: [],
  include: [],
  exclude: [],
  alsoVisit: [],
  similarity: 0.65,
  subdomains: false,
  wholeSite: false,
  respectRobots: true,
  trapGuard: true,
  stripTrackers: true,
  format: true,
  runScripts: false,
  thumbnails: true,
  userAgent: 'Mozilla/5.0 (compatible; SiteMimic/1.0)',
  out: 'mimics',
};

export const RANGES: Record<string, [min: number, max: number, integer: boolean]> = {
  maxPages: [0, 100_000, true],
  maxDepth: [0, 50, true],
  concurrency: [1, 16, true],
  delay: [0, 60_000, true],
  timeout: [1000, 300_000, true],
  retries: [0, 10, true],
  bandwidth: [0, 1_000_000, true],
  maxAssetMb: [0.1, 500, false],
  maxMinutes: [0, 1440, false],
  maxTotalMb: [0, 100_000, false],
  similarity: [0.1, 1, false],
};
const CHOICES: Record<string, string[]> = {
  save: ['templates', 'pages'],
  render: ['auto', 'browser', 'http'],
  scripts: ['auto', 'keep', 'strip'],
};

function validateText(key: string, value: string): void {
  if (key === 'language') {
    if (value && !/^[a-z*][a-z\d,;=.*\- ]*$/i.test(value)) throw new Error('language should look like "fr" or "fr-FR,fr;q=0.9"');
  } else if (key === 'name') {
    if (!value) return;
    if (value.length > 80 || /\p{Cc}/u.test(value)) throw new Error('The project name must be one line of up to 80 characters');
    if (!siteDir(new URL('http://x'), value)) throw new Error('The project name needs at least one letter or number');
  } else if (key === 'proxy') {
    if (!value) return;
    const url = URL.canParse(value) ? new URL(value) : null;
    if (!url || !/^https?:$/.test(url.protocol) || !url.hostname) throw new Error('proxy should look like http://proxy.example.com:8080');
    if (url.username || url.password)
      throw new Error('Leave the login out of the proxy address and use the proxy login setting (--proxy-login)');
  } else if (!value.trim() || /[\r\n]/.test(value)) throw new Error(`${key} must be a non-empty single line`);
}

function validateList(key: string, value: unknown): void {
  if (!Array.isArray(value) || value.length > 200) throw new Error(`${key} must be a list of up to 200 entries`);
  for (const entry of value) {
    if (typeof entry !== 'string' || !entry.trim() || entry.length > 500 || /[\r\n]/.test(entry)) {
      throw new Error(`${key} has an empty or invalid entry`);
    }
    if (key === 'skipTypes' && !ASSET_KINDS.includes(entry)) throw new Error(`${key} can contain: ${ASSET_KINDS.join(', ')}`);
    if (key === 'include' || key === 'exclude') checkPattern(entry);
  }
}

/** Validates a partial set of options, throwing on unknown keys or bad values. */
export function validate(input: unknown): Partial<Options> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('Options must be an object');
  }
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(DEFAULTS, key)) throw new Error(`Unknown option: ${key}`);
    const range = RANGES[key];
    const choices = CHOICES[key];
    if (range) {
      const [min, max, integer] = range;
      if (typeof value !== 'number' || !(value >= min && value <= max) || (integer && !Number.isInteger(value))) {
        throw new Error(`${key} must be ${integer ? 'a whole number' : 'a number'} from ${min} to ${max}`);
      }
    } else if (choices) {
      if (!choices.includes(value as string)) throw new Error(`${key} must be one of: ${choices.join(', ')}`);
    } else if (Array.isArray(DEFAULTS[key as keyof Options])) {
      validateList(key, value);
    } else if (typeof value !== typeof DEFAULTS[key as keyof Options]) {
      throw new Error(`${key} must be a ${typeof DEFAULTS[key as keyof Options]}`);
    } else if (typeof value === 'string') {
      validateText(key, value);
    }
  }
  return input as Partial<Options>;
}

export const configPath = (cwd = process.cwd()) => path.join(cwd, 'mimic.config.json');

/** Defaults overlaid with mimic.config.json, if there is one. */
export async function loadConfig(file = configPath()): Promise<Options> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULTS };
    throw e;
  }
  try {
    return { ...DEFAULTS, ...validate(JSON.parse(text)) };
  } catch (e) {
    throw new Error(`Invalid ${path.basename(file)}: ${(e as Error).message}`);
  }
}

export async function saveConfig(options: Options, file = configPath()): Promise<void> {
  await writeFile(file, JSON.stringify(options, null, 2) + '\n');
}
