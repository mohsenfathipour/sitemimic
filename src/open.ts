import { spawn } from 'node:child_process';

/** Opens a file or URL with the system's default app. Failure is harmless, so it is ignored. */
export function openExternal(target: string): void {
  const [command, args] =
    process.platform === 'darwin' ? ['open', [target]] : process.platform === 'win32' ? ['explorer.exe', [target]] : ['xdg-open', [target]];
  spawn(command as string, args as string[], { stdio: 'ignore', detached: true })
    .on('error', () => {})
    .unref();
}
