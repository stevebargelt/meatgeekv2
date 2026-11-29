import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SILENT_REDIRECT_PATH } from './auth/token';

/**
 * The Content-Security-Policy Vercel sends (repo-root vercel.json) must let
 * the app reach the API named in public/config.json. If either file changes
 * alone, this fails before the deployed app silently loses the API.
 */
const vercel = JSON.parse(readFileSync(resolve(__dirname, '../../../vercel.json'), 'utf8')) as {
  headers?: { source: string; headers: { key: string; value: string }[] }[];
};
const config = JSON.parse(readFileSync(resolve(__dirname, '../public/config.json'), 'utf8')) as {
  apiBaseUrl: string;
};

type Directives = Map<string, string[]>;

function parse(value: string): Directives {
  const directives: Directives = new Map();
  for (const part of value.split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) directives.set(name, sources);
  }
  return directives;
}

/**
 * A Vercel `source` as a regex: a literal path, or a path whose groups are
 * regexes (like "/((?!silent-renew\\.html$).*)"), which Vercel's
 * path-to-regexp passes through as written.
 */
function matches(source: string, path: string): boolean {
  const pattern = source.includes('(') ? source : source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${pattern}$`).test(path);
}

/** Every Content-Security-Policy that vercel.json sends for `path`. */
function cspsFor(path: string): Directives[] {
  return (vercel.headers ?? [])
    .filter(entry => matches(entry.source, path))
    .flatMap(entry => entry.headers)
    .filter(h => h.key.toLowerCase() === 'content-security-policy')
    .map(h => parse(h.value));
}

/** The one CSP for `path`; fails if there is none, or more than one. */
function cspFor(path: string): Directives {
  const csps = cspsFor(path);
  if (csps.length !== 1) {
    throw new Error(`vercel.json sends ${csps.length} Content-Security-Policy headers for ${path}`);
  }
  return csps[0] as Directives;
}

function csp(): Directives {
  return cspFor('/');
}

const SILENT_RENEW = '/silent-renew.html';
const APP_PATHS = [
  '/',
  '/index.html',
  '/cooks/abc',
  '/devices/claim',
  '/config.json',
  '/version.json',
  '/assets/index-abc123.js',
  '/silent-renew.htmlx',
  '/silent-renew.html/x',
  '/x/silent-renew.html',
];

const SIGN_IN = 'https://login.microsoftonline.com';
const SIGNALR = ['https://*.service.signalr.net', 'wss://*.service.signalr.net'];

describe('Content-Security-Policy (vercel.json)', () => {
  it("allows exactly one API origin in connect-src, and it is config.json's apiBaseUrl origin", () => {
    const connect = csp().get('connect-src') ?? [];
    const apiOrigins = connect.filter(
      source => source !== "'self'" && source !== SIGN_IN && !SIGNALR.includes(source)
    );
    expect(apiOrigins).toEqual([new URL(config.apiBaseUrl).origin]);
  });

  it('allows sign-in and SignalR, and nothing else beyond self', () => {
    const directives = csp();
    expect(directives.get('default-src')).toEqual(["'self'"]);
    expect(directives.get('connect-src')).toEqual(
      expect.arrayContaining(["'self'", SIGN_IN, ...SIGNALR])
    );
    // 'self' because Entra redirects MSAL's silent-renew iframe back to
    // silent-renew.html on this origin; without it the iframe is blocked.
    expect(directives.get('frame-src')).toEqual(["'self'", SIGN_IN]);
    expect(directives.get('img-src')).toEqual(["'self'", 'data:']);
    expect(directives.get('object-src')).toEqual(["'none'"]);
    expect(directives.get('base-uri')).toEqual(["'self'"]);
    expect(directives.get('frame-ancestors')).toEqual(["'none'"]);
    expect(directives.has('script-src')).toBe(false);
    expect(directives.has('style-src')).toBe(false);
  });

  it.each(APP_PATHS)("sends exactly one CSP for %s, with frame-ancestors 'none'", path => {
    expect(cspFor(path).get('frame-ancestors')).toEqual(["'none'"]);
  });

  it('lets only the app itself frame the silent-renew page, which may load nothing but its own script', () => {
    const directives = cspFor(SILENT_RENEW);
    expect(directives.get('frame-ancestors')).toEqual(["'self'"]);
    expect(directives.get('default-src')).toEqual(["'none'"]);
    expect(directives.get('script-src')).toEqual(["'self'"]);
    expect(directives.get('object-src')).toEqual(["'none'"]);
    expect(directives.get('base-uri')).toEqual(["'none'"]);
    expect([...directives.keys()].sort()).toEqual(
      ['base-uri', 'default-src', 'frame-ancestors', 'object-src', 'script-src'].sort()
    );
  });

  it('is the page token.ts sends the silent-renew iframe to', () => {
    expect(SILENT_RENEW).toBe(SILENT_REDIRECT_PATH);
  });
});
