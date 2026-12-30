#!/usr/bin/env node
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { styleText } from 'node:util';
import { Command, InvalidArgumentError, Option } from 'commander';
import { type Access, validateAccess } from './access.ts';
import { DEFAULTS, loadConfig, type Options, VERSION, validate } from './config.ts';
import { mimic } from './engine.ts';
import { openExternal } from './open.ts';
import { askHidden } from './prompt.ts';
import { Reporter, size, table } from './reporter.ts';
import { startPanel } from './server.ts';
import { getSite, listSites, zipSite } from './sites.ts';
import { getUnfinished, listUnfinished, projectDir } from './store.ts';

const number = (value: string) => {
  const n = Number(value);
  if (!value.trim() || Number.isNaN(n)) throw new InvalidArgumentError('Not a number.');
  return n;
};

/** For limits that can be switched off. */
const limit = (value: string) => (/^(none|0)$/i.test(value) ? 0 : number(value));

/** Lets a flag be repeated. */
const collect = (value: string, all: string[] = []) => [...all, value];

interface CloneFlags {
  force?: boolean;
  resume?: boolean;
  out?: string;
  name?: string;
  zip?: boolean;
  open?: boolean;
  json?: boolean;
  quiet?: boolean;
  verbose?: boolean;
  ignoreRobots?: boolean;
  keepTrackers?: boolean;
  login?: string;
  cookie?: string;
  header?: string[];
  proxyLogin?: string;
  [option: string]: unknown;
}

/** Splits "user:password". A missing password comes from the environment or a hidden prompt. */
async function readLogin(text: string, variable: string, label: string): Promise<[string, string]> {
  const colon = text.indexOf(':');
  if (colon >= 0) return [text.slice(0, colon), text.slice(colon + 1)];
  return [
    text,
    process.env[variable] ?? (await askHidden(label, `Set ${variable}, or run this in a terminal to be asked for the password`)),
  ];
}

async function readAccess({ login, cookie, header, proxyLogin }: CloneFlags): Promise<Access> {
  if (login === '' || proxyLogin === '') throw new Error('The login is empty. Use user or user:password');
  const [username, password] = login ? await readLogin(login, 'MIMIC_PASSWORD', 'Password for the site: ') : ['', ''];
  const [proxyUsername, proxyPassword] = proxyLogin
    ? await readLogin(proxyLogin, 'MIMIC_PROXY_PASSWORD', 'Password for the proxy: ')
    : ['', ''];
  return validateAccess({ username, password, cookies: cookie ?? '', headers: header ?? [], proxyUsername, proxyPassword });
}

async function clone(url: string, flags: CloneFlags): Promise<void> {
  const { force, resume, zip, open, json, quiet, verbose, ignoreRobots, keepTrackers, login, cookie, header, proxyLogin, ...rest } = flags;
  const config = await loadConfig();
  const out = rest.out ?? config.out;
  // A resumed run keeps its own settings, except for the ones given now.
  const stopped = resume ? await getUnfinished(path.resolve(out), projectDir(url, rest.name ?? '')) : null;
  const options: Options = {
    ...config,
    ...stopped?.options,
    out,
    ...validate(rest),
    ...(ignoreRobots ? { respectRobots: false } : {}),
    ...(keepTrackers ? { stripTrackers: false } : {}),
  };
  const access = await readAccess({ login, cookie, header, proxyLogin });
  const abort = new AbortController();
  process.once('SIGINT', () => {
    process.exitCode = 130;
    abort.abort(new Error('Cancelled'));
  });
  const reporter = new Reporter(quiet || json ? 'quiet' : verbose ? 'verbose' : 'normal');
  const started = performance.now();
  reporter.start(url);
  let result: Awaited<ReturnType<typeof mimic>>;
  try {
    result = await mimic(url, options, Boolean(force), reporter.hooks(abort.signal), access, Boolean(resume));
  } finally {
    reporter.stop();
  }
  const archive = zip ? await writeZip(options.out, path.basename(result.dir)) : undefined;
  if (json) console.log(JSON.stringify({ dir: result.dir, zip: archive, ...result.manifest }, null, 2));
  else {
    reporter.summary(result, (performance.now() - started) / 1000);
    if (archive) console.log(quiet ? archive : `  ${archive}`);
  }
  if (open) openExternal(path.join(result.dir, result.manifest.templates[0]!.file));
}

async function writeZip(out: string, name: string): Promise<string> {
  const root = path.resolve(out);
  const site = await getSite(root, name);
  if (!site) throw new Error(`No clone named ${name} in ${root}. See: mimic list`);
  const file = path.join(root, `${name}.zip`);
  const stream = createWriteStream(file);
  const closed = new Promise<void>((done, fail) => stream.once('close', done).once('error', fail));
  try {
    await Promise.all([zipSite(site, stream), closed]);
  } catch (e) {
    stream.destroy();
    await rm(file, { force: true });
    throw e;
  }
  return file;
}

const program = new Command('mimic')
  .description('Clone a website into a clean, offline theme: one HTML template per layout.')
  .version(VERSION)
  .argument('[url]', 'site to clone, e.g. example.com')
  .optionsGroup('Crawling:')
  .option('--max-pages <n>', 'pages to visit, or "none" (default no limit)', limit)
  .option('--max-minutes <n>', 'stop visiting pages after this long, then build (default no limit)', number)
  .option('--max-depth <n>', `links to follow from the home page, when --max-pages is set (default ${DEFAULTS.maxDepth})`, number)
  .option('--concurrency <n>', `parallel page requests (default ${DEFAULTS.concurrency})`, number)
  .option('--delay <ms>', `gap between page requests (default ${DEFAULTS.delay})`, number)
  .option('--timeout <ms>', `per-request timeout (default ${DEFAULTS.timeout})`, number)
  .option('--retries <n>', `extra attempts when a request fails (default ${DEFAULTS.retries})`, number)
  .option('--bandwidth <KB/s>', 'download speed limit (default no limit)', number)
  .option('--include <pattern>', 'visit only matching pages, e.g. "/blog/*" (repeatable)', collect)
  .option('--exclude <pattern>', 'never visit matching pages, e.g. "/forum/*" (repeatable)', collect)
  .option('--also-visit <address>', 'extra page to visit, even outside the folder or patterns (repeatable)', collect)
  .option('--subdomains', 'also visit subdomains')
  .option('--whole-site', 'leave the starting folder and visit the whole site')
  .option('--no-trap-guard', 'follow endless links such as calendars and filter combinations')
  .option('--ignore-robots', 'ignore robots.txt (only for sites you may copy)')
  .option('--user-agent <text>', 'User-Agent header')
  .option('--language <list>', 'preferred language, e.g. "fr" or "fr-FR,fr;q=0.9"')
  .option('--proxy <address>', 'HTTP proxy, e.g. http://proxy.example.com:8080')
  .optionsGroup('Access (never saved, sent only to the site itself):')
  .option('--login <user[:password]>', 'HTTP login; asks for the password, or reads MIMIC_PASSWORD, if left out')
  .option('--cookie <text>', 'cookies to send, e.g. "session=abc; theme=dark"')
  .option('--header <line>', 'extra header, e.g. "X-Preview: yes" (repeatable)', collect)
  .option('--proxy-login <user[:password]>', 'login for the proxy; the password can come from MIMIC_PROXY_PASSWORD')
  .optionsGroup('Pages:')
  .addOption(new Option('--save <mode>', 'one file per layout, or every page at its own path').choices(['templates', 'pages']))
  .addOption(new Option('--render <mode>', 'how to load pages').choices(['auto', 'browser', 'http']))
  .addOption(new Option('--scripts <mode>', 'what to do with JavaScript').choices(['auto', 'keep', 'strip']))
  .option('--run-scripts', 'open the finished pages in a browser to save files that scripts ask for (slow)')
  .option('--similarity <n>', `0.1-1, higher means more templates (default ${DEFAULTS.similarity})`, number)
  .option('--max-asset-mb <n>', `largest file to save (default ${DEFAULTS.maxAssetMb})`, number)
  .option('--max-total-mb <n>', 'stop saving images, fonts and media after this much (default no limit)', number)
  .option('--skip-types <list>', 'leave on the live site: images,fonts,media,other', (v: string) => v.split(',').map((t) => t.trim()))
  .option('--keep-trackers', 'keep analytics and ad scripts')
  .option('--no-format', 'leave HTML and CSS as they came')
  .option('--no-thumbnails', 'skip the screenshots used by the panel')
  .optionsGroup('Output:')
  .option('--name <text>', 'project name, also used for the folder (default the site address)')
  .option('-o, --out <dir>', `output folder (default ${DEFAULTS.out})`)
  .option('-f, --force', 'replace an earlier clone of the same site')
  .option('--resume', 'continue a stopped run of this site that saves every page')
  .option('--zip', 'also save the clone as a ZIP file')
  .option('--open', 'open the result when done')
  .option('-v, --verbose', 'list every page')
  .option('-q, --quiet', 'print only the output folder')
  .option('--json', 'print the result as JSON')
  .action(async (url: string | undefined, flags: CloneFlags) => {
    if (!url) program.help();
    // Commander sets these to true when the flag is absent, which would hide the config file.
    for (const key of ['format', 'thumbnails', 'trapGuard']) if (program.getOptionValueSource(key) === 'default') delete flags[key];
    await clone(url as string, flags);
  });

program
  .command('panel')
  .description('open the web panel to configure and run clones')
  .option('-p, --port <n>', 'port; the preview uses the next one', number, 4321)
  .option('--no-browser', 'do not open a browser window')
  .action(async ({ port, browser }: { port: number; browser: boolean }) => {
    if (!Number.isInteger(port) || port < 1 || port > 65_534) throw new Error('Port must be from 1 to 65534');
    const url = await startPanel(port);
    console.log(`Site Mimic panel: ${url}\nPress Ctrl+C to stop.`);
    if (browser) openExternal(url);
  });

program
  .command('list')
  .description('list the sites you have cloned')
  .action(async () => {
    const root = path.resolve((await loadConfig()).out);
    const [sites, unfinished] = await Promise.all([listSites(root), listUnfinished(root)]);
    for (const u of unfinished) {
      console.log(
        `  Stopped: ${u.name}, ${u.pages} pages saved${u.left ? `, ${u.left} left` : ''}. Continue with: mimic ${u.source}${u.options.name ? ` --name "${u.options.name}"` : ''} --resume`,
      );
    }
    if (!sites.length && unfinished.length) return;
    if (!sites.length) return console.log('No clones yet. Start with: mimic example.com');
    const rows = sites.map(({ name, manifest: m }) => [
      name,
      String(m.templates.length),
      String(m.stats.pages),
      size(m.stats.bytes),
      new Date(m.createdAt).toLocaleString(),
    ]);
    console.log(table(['Folder', 'Files', 'Pages', 'Size', 'Cloned'], rows));
  });

program
  .command('zip')
  .description('save an earlier clone as a ZIP file')
  .argument('<folder>', 'folder name, as shown by "mimic list"')
  .action(async (name: string) => console.log(await writeZip((await loadConfig()).out, name)));

program.parseAsync().catch((e: Error) => {
  console.error(`${styleText('red', 'Error:', { stream: process.stderr })} ${e.message}`);
  process.exitCode ||= 1;
});
