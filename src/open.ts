import { spawn } from 'node:child_process';
import path from 'node:path';

/** Opens a file or URL with the system's default app. Failure is harmless, so it is ignored. */
export function openExternal(target: string): void {
  const [command, args] =
    process.platform === 'darwin' ? ['open', [target]] : process.platform === 'win32' ? ['explorer.exe', [target]] : ['xdg-open', [target]];
  spawn(command as string, args as string[], { stdio: 'ignore', detached: true })
    .on('error', () => {})
    .unref();
}

/** Shows a folder in the system's file manager. `inside` is a file in it. */
export function openFolder(dir: string, inside: string): Promise<void> {
  const [command, args]: [string, string[]] =
    process.platform === 'darwin'
      ? // Selects the file instead of opening the folder, which macOS would try to run if its name ends in ".app".
        ['open', ['-R', path.join(dir, inside)]]
      : [process.platform === 'win32' ? 'explorer.exe' : 'xdg-open', [dir]];
  return new Promise((done, fail) => {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.once('error', () => fail(new Error(`Could not open the folder. It is at ${dir}`)));
    child.once('spawn', () => {
      child.unref();
      done();
    });
  });
}
