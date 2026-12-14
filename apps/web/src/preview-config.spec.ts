import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { SHA_VARIABLES } from '../build/version-json';
import { parseConfig } from './config/config';

/**
 * A Vercel preview (agent-vercel-preview.yml) and production are the same
 * build: the API and sign-in hosts come only from the committed
 * public/config.json, fetched at runtime, never from a Vercel environment
 * variable. So no Preview environment variable can point a preview at another
 * API or tenant, and that file must name dev (#969).
 */
const WEB = resolve(__dirname, '..');
const parsed: unknown = JSON.parse(readFileSync(join(WEB, 'public/config.json'), 'utf8'));
const result = parseConfig(parsed);
if (result.kind === 'invalid') {
  throw new Error(`public/config.json: ${result.problems.join(' ')}`);
}
const config = result.config;

/** The dev Function App (Terraform: meatgeek-v2-dev-func-<suffix>). */
const DEV_API_HOST = /^meatgeek-v2-dev-func-[0-9a-f]+\.azurewebsites\.net$/;
/** The tenant the dev API and dev sign-in use (verify-meatgeek's doctor). */
const DEV_TENANT = '7466b411-ac2e-49a0-b5d5-b1e866d26bac';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|js|mjs|cjs|html)$/.test(name) && !/\.spec\.tsx?$/.test(name) ? [path] : [];
  });
}

describe('what a preview build reads', () => {
  it('reads no environment variable in the app or its HTML', () => {
    const files = [
      ...sourceFiles(join(WEB, 'src')),
      join(WEB, 'index.html'),
      join(WEB, 'silent-renew.html'),
    ];
    const readers = files
      .filter(file => /import\.meta\.env|process\.env/.test(readFileSync(file, 'utf8')))
      .map(file => relative(WEB, file));
    expect(readers).toEqual([]);
  });

  it('passes the environment at build time only to version.json, which reads the commit', () => {
    const vite = readFileSync(join(WEB, 'vite.config.ts'), 'utf8');
    expect(vite.match(/process\.env|import\.meta\.env|loadEnv|\bdefine\s*:/g)).toEqual([
      'process.env',
    ]);
    expect(vite).toContain('versionJson(process.env)');
    expect([...SHA_VARIABLES]).toEqual(['VERCEL_GIT_COMMIT_SHA', 'GITHUB_SHA']);
  });
});

describe('public/config.json, which every preview serves', () => {
  it('calls the dev API', () => {
    const url = new URL(config.apiBaseUrl);
    expect(url.protocol).toBe('https:');
    expect(url.hostname).toMatch(DEV_API_HOST);
    expect(url.hostname).not.toMatch(/prod/);
  });

  it('signs in through the dev tenant', () => {
    expect(config.tenantId).toBe(DEV_TENANT);
    expect(config.apiScope).toMatch(/^api:\/\/[0-9a-f-]+\/access_as_user$/);
  });
});
