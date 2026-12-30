import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

export interface Options {
  render: 'auto' | 'browser' | 'http';
  scripts: 'auto' | 'keep' | 'strip';
  maxPages: number;
  maxDepth: number;
  concurrency: number;
  /** Minimum gap between page requests, in ms. */
  delay: number;
  /** Per-request timeout, in ms. */
  timeout: number;
  maxAssetMb: number;
  /** 0..1: how alike two pages must be to share a template. */
  similarity: number;
  subdomains: boolean;
  /** Visit the whole site even when the start address is inside a folder. */
  wholeSite: boolean;
  respectRobots: boolean;
  stripTrackers: boolean;
  /** Pretty-print HTML and CSS. */
  format: boolean;
  /** Take a screenshot of each template for the panel. */
  thumbnails: boolean;
  userAgent: string;
  out: string;
}

export const VERSION: string = createRequire(import.meta.url)('../package.json').version;

export const DEFAULTS: Options = {
  render: 'auto',
  scripts: 'auto',
  maxPages: 100,
  maxDepth: 5,
  concurrency: 4,
  delay: 200,
  timeout: 30_000,
  maxAssetMb: 25,
  similarity: 0.65,
  subdomains: false,
  wholeSite: false,
  respectRobots: true,
  stripTrackers: true,
  format: true,
  thumbnails: true,
  userAgent: 'Mozilla/5.0 (compatible; SiteMimic/1.0)',
  out: 'mimics',
};

export const RANGES: Record<string, [min: number, max: number, integer: boolean]> = {
  maxPages: [1, 2000, true],
  maxDepth: [0, 50, true],
  concurrency: [1, 16, true],
  delay: [0, 60_000, true],
  timeout: [1000, 300_000, true],
  maxAssetMb: [0.1, 500, false],
  similarity: [0.1, 1, false],
};
const CHOICES: Record<string, string[]> = {
  render: ['auto', 'browser', 'http'],
  scripts: ['auto', 'keep', 'strip'],
};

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
    } else if (typeof value !== typeof DEFAULTS[key as keyof Options]) {
      throw new Error(`${key} must be a ${typeof DEFAULTS[key as keyof Options]}`);
    } else if (typeof value === 'string' && (!value.trim() || /[\r\n]/.test(value))) {
      throw new Error(`${key} must be a non-empty single line`);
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
