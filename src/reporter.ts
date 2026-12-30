import { styleText } from 'node:util';
import type { Hooks, Progress, Result } from './engine.ts';

type Style = Parameters<typeof styleText>[0];
const out = (style: Style, text: string) => styleText(style, text, { stream: process.stdout });
const err = (style: Style, text: string) => styleText(style, text, { stream: process.stderr });

export const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

export function table(head: string[], rows: string[][]): string {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]!))).join('   ');
  return [out('dim', line(head)), ...rows.map(line)].map((l) => `  ${l}`).join('\n');
}

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const describe = (p: Progress) =>
  ({
    crawling: `Visiting pages  ${p.done}/${p.total}`,
    building: `Building templates  ${p.done}/${p.total}, ${p.assets} assets`,
    capturing: `Taking screenshots  ${p.done}/${p.total}`,
    done: 'Finishing',
  })[p.phase];

/** Progress goes to stderr, so stdout holds only results and can be piped. */
export class Reporter {
  private mode: 'normal' | 'verbose' | 'quiet';
  private live: boolean;
  private status = 'Connecting';
  private frame = 0;
  private timer?: NodeJS.Timeout;

  constructor(mode: 'normal' | 'verbose' | 'quiet') {
    this.mode = mode;
    this.live = mode !== 'quiet' && process.stderr.isTTY === true;
  }

  start(url: string): void {
    if (this.mode === 'quiet') return;
    process.stderr.write(`${err('bold', 'Site Mimic')}  ${url}\n`);
    if (this.live) this.timer = setInterval(() => this.draw(), 80);
  }

  hooks(signal: AbortSignal): Hooks {
    return {
      signal,
      progress: (p) => {
        this.status = describe(p);
      },
      log: (message, level) => {
        if (this.mode === 'quiet' || (level === 'info' && this.mode !== 'verbose')) return;
        this.clear();
        process.stderr.write(level === 'warn' ? `${err('yellow', '!')} ${message}\n` : `${err('dim', `  ${message}`)}\n`);
      },
    };
  }

  stop(): void {
    clearInterval(this.timer);
    this.clear();
  }

  summary({ dir, manifest }: Result, seconds: number): void {
    if (this.mode === 'quiet') return void console.log(dir);
    const { pages, assets, bytes } = manifest.stats;
    const rows = manifest.templates.map((t) => [t.file, String(t.pages.length), t.source]);
    console.log(`\n${table(['Template', 'Pages', 'Based on'], rows)}\n`);
    console.log(
      `${out('green', '✔')} ${manifest.templates.length} templates from ${pages} pages, ${assets} assets, ${size(bytes)}, in ${seconds.toFixed(1)}s`,
    );
    console.log(`  ${dir}`);
  }

  private draw(): void {
    this.frame = (this.frame + 1) % FRAMES.length;
    const text = this.status.slice(0, Math.max(10, (process.stderr.columns ?? 80) - 4));
    process.stderr.write(`\r\x1b[2K${err('cyan', FRAMES[this.frame]!)} ${text}`);
  }

  private clear(): void {
    if (this.live) process.stderr.write('\r\x1b[2K');
  }
}
