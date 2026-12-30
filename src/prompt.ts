import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

/** Asks for a password in the terminal without showing what is typed. */
export function askHidden(label: string, unavailable: string): Promise<string> {
  if (!process.stdin.isTTY) return Promise.reject(new Error(unavailable));
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const terminal = createInterface({ input: process.stdin, output: silent, terminal: true });
  process.stderr.write(label);
  return new Promise((done, fail) => {
    let answer: string | undefined;
    terminal.once('close', () => {
      process.stderr.write('\n');
      if (answer === undefined) {
        process.exitCode = 130;
        fail(new Error('Cancelled'));
      } else done(answer);
    });
    terminal.question('', (text) => {
      answer = text;
      terminal.close();
    });
  });
}
