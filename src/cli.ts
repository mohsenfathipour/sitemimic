#!/usr/bin/env node
import path from 'node:path';
import { Command, InvalidArgumentError, Option } from 'commander';
import { DEFAULTS, loadConfig, validate, type Options } from './config.ts';
import { mimic } from './engine.ts';
import { startPanel } from './server.ts';

const number = (value: string) => {
  const n = Number(value);
  if (!value.trim() || Number.isNaN(n)) throw new InvalidArgumentError('Not a number.');
  return n;
};

const program = new Command('mimic')
  .description('Clone a website into a clean, offline theme: one HTML template per layout.')
  .version('0.1.0')
  .argument('[url]', 'site to clone, e.g. example.com')
  .addOption(new Option('--render <mode>', 'how to load pages').choices(['auto', 'browser', 'http']))
  .addOption(new Option('--scripts <mode>', 'what to do with JavaScript').choices(['auto', 'keep', 'strip']))
  .option('--max-pages <n>', `pages to visit (default ${DEFAULTS.maxPages})`, number)
  .option('--max-depth <n>', `links to follow from the home page (default ${DEFAULTS.maxDepth})`, number)
  .option('--concurrency <n>', `parallel page requests (default ${DEFAULTS.concurrency})`, number)
  .option('--delay <ms>', `gap between page requests (default ${DEFAULTS.delay})`, number)
  .option('--timeout <ms>', `per-request timeout (default ${DEFAULTS.timeout})`, number)
  .option('--max-asset-mb <n>', `largest file to save (default ${DEFAULTS.maxAssetMb})`, number)
  .option('--similarity <n>', `0.1-1, higher means more templates (default ${DEFAULTS.similarity})`, number)
  .option('--subdomains', 'also visit subdomains')
  .option('--ignore-robots', 'ignore robots.txt (only for sites you may copy)')
  .option('--keep-trackers', 'keep analytics and ad scripts')
  .option('--user-agent <text>', 'User-Agent header')
  .option('-o, --out <dir>', `output folder (default ${DEFAULTS.out})`)
  .option('-f, --force', 'replace an earlier clone of the same site')
  .action(async (url: string | undefined, flags: Record<string, unknown>) => {
    if (!url) program.help();
    const { force, ignoreRobots, keepTrackers, ...rest } = flags;
    const options: Options = {
      ...(await loadConfig()),
      ...validate(rest),
      ...(ignoreRobots ? { respectRobots: false } : {}),
      ...(keepTrackers ? { stripTrackers: false } : {}),
    };
    const abort = new AbortController();
    process.once('SIGINT', () => abort.abort(new Error('Cancelled')));
    const { dir, manifest } = await mimic(url!, options, Boolean(force), {
      signal: abort.signal,
      log: (message, level) => (level === 'warn' ? console.warn(`! ${message}`) : console.log(`  ${message}`)),
    });
    const { pages, assets, bytes } = manifest.stats;
    console.log(`\nDone: ${manifest.templates.length} template(s) from ${pages} page(s), ${assets} asset(s), ${(bytes / 1024 / 1024).toFixed(1)} MB`);
    console.log(`Open ${path.join(dir, 'home.html')}`);
  });

program
  .command('panel')
  .description('open the web panel to configure and run clones')
  .option('-p, --port <n>', 'port; the preview uses the next one', number, 4321)
  .action(async ({ port }: { port: number }) => {
    if (!Number.isInteger(port) || port < 1 || port > 65_534) throw new Error('Port must be from 1 to 65534');
    const url = await startPanel(port);
    console.log(`Site Mimic panel: ${url}\nPress Ctrl+C to stop.`);
  });

program.parseAsync().catch((e: Error) => {
  console.error(`Error: ${e.message}`);
  process.exitCode = 1;
});
