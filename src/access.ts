import { bareHost } from './url.ts';

/**
 * What a run needs to get in. Kept apart from Options on purpose: options are
 * written to mimic.json, the config file and the panel, and these must never be.
 */
export interface Access {
  username: string;
  password: string;
  /** As in a Cookie header: "name=value; other=value". */
  cookies: string;
  /** Lines such as "X-Preview: yes". */
  headers: string[];
  proxyUsername: string;
  proxyPassword: string;
}

export const NO_ACCESS: Access = { username: '', password: '', cookies: '', headers: [], proxyUsername: '', proxyPassword: '' };

const HEADER = /^([!#$%&'*+.^_`|~\w-]+):\s*(\S.*)$/;
const RESERVED = /^(host|connection|content-length|transfer-encoding|upgrade|te|trailer|expect|keep-alive|proxy-.*)$/i;
const HEADER_TEXT = /^[\t\x20-\x7e\x80-\xff]*$/;

/** Checks access details. Messages never repeat the value, since they are shown and logged. */
export function validateAccess(input: unknown): Access {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error('Access must be an object');
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(NO_ACCESS, key)) throw new Error('Unknown access setting');
    if (key === 'headers') {
      if (!Array.isArray(value) || value.length > 50) throw new Error('Headers must be a list of up to 50 lines');
      value.forEach((line, i) => {
        const name = typeof line === 'string' && line.length <= 8000 && HEADER_TEXT.test(line) ? HEADER.exec(line)?.[1] : undefined;
        if (!name) throw new Error(`Header ${i + 1} should look like "Name: value"`);
        if (RESERVED.test(name)) throw new Error(`The ${name} header cannot be set`);
      });
    } else if (typeof value !== 'string' || value.length > 16_000 || /[\r\n\0]/.test(value)) {
      throw new Error(`The ${key} setting must be a single line of text`);
    }
  }
  const access = { ...NO_ACCESS, ...input };
  if (!HEADER_TEXT.test(access.cookies)) throw new Error('Cookies contain characters that cannot be sent');
  if (access.username.includes(':') || access.proxyUsername.includes(':')) throw new Error('A username cannot contain ":"');
  if (access.password && !access.username) throw new Error('Enter the username that goes with the password');
  if (access.proxyPassword && !access.proxyUsername) throw new Error('Enter the username that goes with the proxy password');
  return access;
}

/** Which kinds of access were used. Safe to save: it holds no values. */
export function accessKinds(access: Access): string[] {
  return [
    access.username && 'login',
    access.cookies && 'cookies',
    access.headers.length && 'headers',
    access.proxyUsername && 'proxy login',
  ].filter((kind) => typeof kind === 'string' && kind !== '') as string[];
}

/** True when the site itself, not just a proxy, receives something private. */
export const isPrivate = (access: Access) => Boolean(access.username || access.cookies || access.headers.length);

export const basic = (username: string, password: string) => `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;

/** Only the site being cloned may see its access details, and never over a weaker connection. */
export function isTrusted(url: URL, start: URL): boolean {
  return bareHost(url.host) === bareHost(start.host) && (url.protocol === start.protocol || url.protocol === 'https:');
}

export function addAccess(headers: Headers, access: Access): void {
  for (const line of access.headers) {
    const [, name, value] = HEADER.exec(line)!;
    headers.set(name!, value!);
  }
  if (access.username && !headers.has('authorization')) headers.set('authorization', basic(access.username, access.password));
  if (access.cookies) headers.set('cookie', [access.cookies, headers.get('cookie')].filter(Boolean).join('; '));
}

const RISKY = /(^|[/?&=_-])((log|sign)[-_]?(out|off)|delete|remove|destroy|trash|unsubscribe)(\.\w+)?([/?&=]|$)/i;

/** Links that could end the session or change something when followed while logged in. */
export const isRisky = (url: URL) => RISKY.test(url.pathname + url.search);
